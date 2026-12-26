// Unit tests for native/tapcore.h. Built and run by test/tap.test.mjs.
#include <pthread.h>
#include <stdio.h>
#include "../native/tapcore.h"
#undef NDEBUG
#include <assert.h>

static m2r_ring ring;
enum { TOTAL = 6000000 };

static void *produce(void *arg) {
  (void)arg;
  float buf[1024];
  for (int next = 0; next < TOTAL;) {
    int n = 2 + (next % 511) * 2;
    if (n > TOTAL - next) n = TOTAL - next;
    for (int i = 0; i < n; i++) buf[i] = (float)(next + i);
    while (!m2r_ring_write(&ring, buf, (size_t)n)) sched_yield();
    next += n;
  }
  return NULL;
}

int main(void) {
  // Every 24-bit value (so every 16-bit one too) survives int -> float -> int.
  for (int32_t v = -8388608; v <= 8388607; v++) assert(m2r_f32_to_s24((float)v / 8388608.0f) == v);
  assert(m2r_f32_to_s24(1.0f) == 8388607 && m2r_f32_to_s24(2.0f) == 8388607);
  assert(m2r_f32_to_s24(-2.0f) == -8388608 && m2r_f32_to_s24(NAN) == 0);

  // Grid detection.
  float s16[2] = {1.0f / 32768, -0.5f}, s24[2] = {3.0f / 8388608, 0.25f}, vol[2] = {0.7f * 3 / 32768, 0.1f}, z[2] = {0, 0};
  m2r_stats a = {0}, b = {0}, c = {0}, d = {0};
  m2r_stats_add(&a, s16, 2);
  m2r_stats_add(&b, s24, 2);
  m2r_stats_add(&c, vol, 2);
  m2r_stats_add(&d, z, 2);
  assert(!strcmp(m2r_stats_grid(&a), "16-bit") && !strcmp(m2r_stats_grid(&b), "24-bit"));
  assert(!strcmp(m2r_stats_grid(&c), "off-grid") && !strcmp(m2r_stats_grid(&d), "silent"));

  // Gain detection: scaled integers share a step, filtered ones don't.
  enum { N = 200000 };
  float *sig = malloc(N * sizeof(float));
  uint32_t seed = 1;
  for (int i = 0; i < N; i++) sig[i] = (float)((int32_t)((seed = seed * 1664525u + 1013904223u) >> 14) - 131072) / 8388608.0f;
  assert(fabs(m2r_find_step(sig, N) * 8388608.0 - 1.0) < 1e-3);
  for (int i = 0; i < N; i++) sig[i] *= 0.7313f;
  assert(fabs(m2r_find_step(sig, N) * 8388608.0 - 0.7313) < 1e-3);
  for (int i = N - 1; i > 0; i--) sig[i] = sig[i] * 0.61803f + sig[i - 1] * 0.31415f;
  assert(m2r_find_step(sig, N) == 0);
  free(sig);

  // Ring: a write that does not fit is refused whole, then order holds across
  // threads and wrap-around.
  assert(m2r_ring_init(&ring, 4096));
  float *big = calloc(4097, sizeof(float));
  assert(!m2r_ring_write(&ring, big, 4097) && m2r_ring_read(&ring, big, 1) == 0);
  free(big);
  pthread_t t;
  pthread_create(&t, NULL, produce, NULL);
  float out[777];
  for (int expect = 0; expect < TOTAL;) {
    size_t n = m2r_ring_read(&ring, out, 777);
    if (!n) sched_yield();
    for (size_t i = 0; i < n; i++) assert(out[i] == (float)expect++);
  }
  pthread_join(t, NULL);
  puts("ok");
  return 0;
}
