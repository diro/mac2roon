// Platform-independent pieces of mac2roon-tap: sample conversion, WAV header,
// lock-free ring buffer and signal statistics. Plain C so it can be unit-tested
// on any OS (see test/tapcore.test.c).
#ifndef MAC2ROON_TAPCORE_H
#define MAC2ROON_TAPCORE_H

#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// ---- float32 -> signed 24-bit little endian --------------------------------
// float32 represents every 24-bit integer sample exactly, and scaling by 2^23
// only moves the exponent, so untouched <=24-bit audio survives bit for bit.
static inline int32_t m2r_f32_to_s24(float x) {
  if (!(x == x)) return 0; // NaN
  double v = (double)x * 8388608.0;
  if (v >= 8388607.0) return 8388607;
  if (v <= -8388608.0) return -8388608;
  return (int32_t)lrint(v);
}

static inline void m2r_put_s24(uint8_t *p, int32_t v) {
  uint32_t u = (uint32_t)v;
  p[0] = (uint8_t)u;
  p[1] = (uint8_t)(u >> 8);
  p[2] = (uint8_t)(u >> 16);
}

// ---- endless WAV header (24-bit PCM) ---------------------------------------
#define M2R_WAV_HEADER_BYTES 44
static inline void m2r_le32(uint8_t *p, uint32_t v) {
  for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}
static inline void m2r_le16(uint8_t *p, uint16_t v) {
  p[0] = (uint8_t)v;
  p[1] = (uint8_t)(v >> 8);
}
static inline void m2r_wav_header(uint8_t h[M2R_WAV_HEADER_BYTES], uint32_t rate, uint16_t ch) {
  memcpy(h, "RIFF", 4);
  m2r_le32(h + 4, 0xFFFFFFFFu); // unknown length: live stream
  memcpy(h + 8, "WAVEfmt ", 8);
  m2r_le32(h + 16, 16);
  m2r_le16(h + 20, 1); // PCM
  m2r_le16(h + 22, ch);
  m2r_le32(h + 24, rate);
  m2r_le32(h + 28, rate * ch * 3u);
  m2r_le16(h + 32, (uint16_t)(ch * 3));
  m2r_le16(h + 34, 24);
  memcpy(h + 36, "data", 4);
  m2r_le32(h + 40, 0xFFFFFFFFu);
}

// ---- single-producer / single-consumer float ring --------------------------
typedef struct {
  float *data;
  size_t cap; // power of two, in samples
  _Atomic size_t head; // written by producer
  _Atomic size_t tail; // written by consumer
} m2r_ring;

static inline bool m2r_ring_init(m2r_ring *r, size_t min_samples) {
  size_t cap = 1;
  while (cap < min_samples) cap <<= 1;
  r->data = (float *)calloc(cap, sizeof(float));
  r->cap = cap;
  atomic_init(&r->head, 0);
  atomic_init(&r->tail, 0);
  return r->data != NULL;
}

// All-or-nothing, so a full ring can never split a frame and swap channels.
static inline bool m2r_ring_write(m2r_ring *r, const float *src, size_t n) {
  size_t head = atomic_load_explicit(&r->head, memory_order_relaxed);
  size_t tail = atomic_load_explicit(&r->tail, memory_order_acquire);
  if (n > r->cap - (head - tail)) return false;
  size_t at = head & (r->cap - 1);
  size_t first = n < r->cap - at ? n : r->cap - at;
  memcpy(r->data + at, src, first * sizeof(float));
  memcpy(r->data, src + first, (n - first) * sizeof(float));
  atomic_store_explicit(&r->head, head + n, memory_order_release);
  return true;
}

static inline size_t m2r_ring_read(m2r_ring *r, float *dst, size_t max) {
  size_t tail = atomic_load_explicit(&r->tail, memory_order_relaxed);
  size_t head = atomic_load_explicit(&r->head, memory_order_acquire);
  size_t n = head - tail < max ? head - tail : max;
  size_t at = tail & (r->cap - 1);
  size_t first = n < r->cap - at ? n : r->cap - at;
  memcpy(dst, r->data + at, first * sizeof(float));
  memcpy(dst + first, r->data, (n - first) * sizeof(float));
  atomic_store_explicit(&r->tail, tail + n, memory_order_release);
  return n;
}

// ---- signal statistics -----------------------------------------------------
// "Grid" = does every sample land exactly on a 16- or 24-bit integer step?
// Untouched lossless audio does. Volume scaling, EQ, Sound Check, resampling and
// lossy decoding push samples off the grid.
typedef struct {
  uint64_t samples, nonzero, off16, off24;
  float peak;
} m2r_stats;

static inline void m2r_stats_add(m2r_stats *s, const float *x, size_t n) {
  for (size_t i = 0; i < n; i++) {
    float a = fabsf(x[i]);
    s->samples++;
    if (a == 0.0f) continue;
    s->nonzero++;
    if (a > s->peak) s->peak = a;
    double v16 = (double)x[i] * 32768.0, v24 = (double)x[i] * 8388608.0;
    if (v16 != rint(v16)) s->off16++;
    if (v24 != rint(v24)) s->off24++;
  }
}

static inline const char *m2r_stats_grid(const m2r_stats *s) {
  if (!s->nonzero) return "silent";
  if (!s->off16) return "16-bit";
  if (!s->off24) return "24-bit";
  return "off-grid";
}

// If a constant gain (volume, Sound Check) was applied to integer samples, all
// of them are still multiples of one step, just not a power of two. Returns that
// step, or 0 if there is none (resampling, EQ, lossy decoding, dither).
static inline double m2r_find_step(const float *x, size_t n) {
  double min = 0;
  for (size_t i = 0; i < n; i++) {
    double a = fabs((double)x[i]);
    if (a > 0 && (min == 0 || a < min)) min = a;
  }
  if (min == 0) return 0;
  for (int m = 1; m <= 16; m++) { // the smallest sample may be step * m
    double step = min / m;
    size_t seen = 0, hit = 0;
    for (size_t i = 0; i < n; i++) {
      double k = fabs((double)x[i]) / step;
      if (k < 0.5 || k > 4096) continue; // beyond this, float rounding blurs it
      seen++;
      if (fabs(k - rint(k)) < 0.02) hit++;
    }
    if (seen >= 200 && hit >= seen * 0.99) return step;
  }
  return 0;
}

#endif
