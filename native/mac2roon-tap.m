// mac2roon-tap: capture Apple Music (or all apps) with a Core Audio process tap
// and write an endless 24-bit WAV to stdout. Needs macOS 14.2+; no BlackHole.
//
//   mac2roon-tap [--bundle-id com.apple.Music | --all] [--no-mute] [--probe SECONDS]
//
// For measurements (scripts/verify-tap.mjs):
//   --pid N          tap one process        --dump FILE   save --probe samples as f32
//   --play FILE      play stereo f32 straight to the output device, then exit
//   --mixdown        tap a stereo mixdown instead of the device's own stream
//   --no-subdevice   leave the output device out of the aggregate's device list
//
// stdout: WAV audio (or, with --probe, nothing).
// stderr: one JSON object per line. src/tap.mjs reads these events:
//   authorizing | started {rate,channels} | audio | no-audio | dropped {frames}
//   restart {reason}  -> the format/device/app changed; run the helper again
//   error {message}   | probe {...}
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#include <dlfcn.h>
#include <errno.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <unistd.h>
#include "tapcore.h"

extern char **environ;

enum { EXIT_RESTART = 3, EXIT_NO_PROCESS = 4 };
#define NO_AUDIO_SECONDS 6
#define RING_SECONDS 4

static void emit(NSDictionary *event) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:event options:NSJSONWritingSortedKeys error:nil];
  NSMutableData *line = [json mutableCopy];
  [line appendBytes:"\n" length:1];
  (void)write(STDERR_FILENO, line.bytes, line.length);
}

static NSString *osstatus(OSStatus s) {
  char c[4] = {(char)(s >> 24), (char)(s >> 16), (char)(s >> 8), (char)s};
  for (int i = 0; i < 4; i++)
    if (c[i] < 32 || c[i] > 126) return [NSString stringWithFormat:@"%d", (int)s];
  return [NSString stringWithFormat:@"'%c%c%c%c' (%d)", c[0], c[1], c[2], c[3], (int)s];
}

// ---- state + teardown ------------------------------------------------------

static AudioObjectID gTap = kAudioObjectUnknown;
static AudioObjectID gAggregate = kAudioObjectUnknown;
static AudioDeviceIOProcID gProc = NULL;
static m2r_ring gRing;
static _Atomic uint64_t gDroppedFrames;
static _Atomic bool gQuitting;

// Safe from any thread; only the first caller tears down. coreaudiod also
// removes private taps and aggregates if we are SIGKILLed.
__attribute__((noreturn)) static void quit(int code) {
  if (atomic_exchange(&gQuitting, true))
    for (;;) pause();
  if (gAggregate != kAudioObjectUnknown) {
    if (gProc) {
      AudioDeviceStop(gAggregate, gProc);
      AudioDeviceDestroyIOProcID(gAggregate, gProc);
    }
    AudioHardwareDestroyAggregateDevice(gAggregate);
  }
  if (gTap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(gTap);
  _exit(code);
}

__attribute__((noreturn)) static void fail(NSString *what, OSStatus s) {
  emit(@{@"event" : @"error", @"message" : [NSString stringWithFormat:@"%@ failed: %@", what, osstatus(s)]});
  quit(1);
}

__attribute__((noreturn)) static void restart(NSString *reason) {
  emit(@{@"event" : @"restart", @"reason" : reason});
  quit(EXIT_RESTART);
}

// ---- Core Audio property helpers -------------------------------------------

static AudioObjectPropertyAddress addr(AudioObjectPropertySelector sel, AudioObjectPropertyScope scope) {
  return (AudioObjectPropertyAddress){sel, scope, kAudioObjectPropertyElementMain};
}

static NSArray<NSNumber *> *objectList(AudioObjectID obj, AudioObjectPropertySelector sel,
                                       AudioObjectPropertyScope scope) {
  AudioObjectPropertyAddress a = addr(sel, scope);
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(obj, &a, 0, NULL, &size) != noErr || !size) return @[];
  NSMutableData *buf = [NSMutableData dataWithLength:size];
  if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, buf.mutableBytes) != noErr) return @[];
  const AudioObjectID *ids = buf.bytes;
  NSMutableArray *out = [NSMutableArray array];
  for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) [out addObject:@(ids[i])];
  return out;
}

static NSString *stringProperty(AudioObjectID obj, AudioObjectPropertySelector sel) {
  AudioObjectPropertyAddress a = addr(sel, kAudioObjectPropertyScopeGlobal);
  CFStringRef s = NULL;
  UInt32 size = sizeof(s);
  if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, &s) != noErr || !s) return nil;
  return CFBridgingRelease(s);
}

static AudioObjectID defaultOutput(void) {
  AudioObjectPropertyAddress a =
      addr(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal);
  AudioObjectID dev = kAudioObjectUnknown;
  UInt32 size = sizeof(dev);
  AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, &dev);
  return dev;
}

static Float64 nominalRate(AudioObjectID dev) {
  AudioObjectPropertyAddress a = addr(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal);
  Float64 rate = 0;
  UInt32 size = sizeof(rate);
  AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, &rate);
  return rate;
}

static void watch(AudioObjectID obj, AudioObjectPropertySelector sel, dispatch_queue_t q,
                   dispatch_block_t block) {
  AudioObjectPropertyAddress a = addr(sel, kAudioObjectPropertyScopeGlobal);
  AudioObjectAddPropertyListenerBlock(obj, &a, q, ^(UInt32 n, const AudioObjectPropertyAddress *p) {
    block();
  });
}

// Audio process objects belonging to the app (it may own helper processes).
static NSArray<NSNumber *> *processesFor(NSString *bundleID) {
  NSMutableArray *out = [NSMutableArray array];
  NSString *prefix = [bundleID stringByAppendingString:@"."];
  for (NSNumber *p in objectList(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList,
                                 kAudioObjectPropertyScopeGlobal)) {
    NSString *b = stringProperty(p.unsignedIntValue, kAudioProcessPropertyBundleID);
    if ([b isEqualToString:bundleID] || [b hasPrefix:prefix]) [out addObject:p];
  }
  return [out sortedArrayUsingSelector:@selector(compare:)];
}

static NSArray<NSNumber *> *processForPID(pid_t pid) {
  AudioObjectPropertyAddress a =
      addr(kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyScopeGlobal);
  AudioObjectID obj = kAudioObjectUnknown;
  UInt32 size = sizeof(obj);
  AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, sizeof(pid), &pid, &size, &obj);
  return obj == kAudioObjectUnknown ? @[] : @[ @(obj) ];
}

// ---- measurement: exact playback -------------------------------------------
// Writes samples straight into the device's IO buffers, with no player, queue or
// converter in between, so the tap's input is known exactly.
static int playFile(NSString *path) {
  NSData *file = [NSData dataWithContentsOfFile:path];
  const float *src = file.bytes;
  const size_t frames = file.length / (2 * sizeof(float));
  AudioObjectID dev = defaultOutput();
  static _Atomic size_t pos;
  static AudioDeviceIOProcID proc;
  if (!frames) return 1;
  OSStatus s = AudioDeviceCreateIOProcIDWithBlock(
      &proc, dev, NULL,
      ^(const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *inTime,
        AudioBufferList *out, const AudioTimeStamp *outTime) {
        size_t at = atomic_load(&pos), n = 0;
        UInt32 channel = 0;
        for (UInt32 b = 0; b < out->mNumberBuffers; b++) {
          AudioBuffer *buf = &out->mBuffers[b];
          if (!buf->mData || !buf->mNumberChannels) continue;
          float *dst = buf->mData;
          n = buf->mDataByteSize / sizeof(float) / buf->mNumberChannels;
          for (size_t i = 0; i < n; i++)
            for (UInt32 c = 0; c < buf->mNumberChannels; c++)
              dst[i * buf->mNumberChannels + c] =
                  channel + c < 2 && at + i < frames ? src[(at + i) * 2 + channel + c] : 0.0f;
          channel += buf->mNumberChannels;
        }
        atomic_store(&pos, at + n);
      });
  if (s == noErr) s = AudioDeviceStart(dev, proc);
  if (s != noErr) fail(@"playback", s);
  while (atomic_load(&pos) < frames) usleep(20000);
  usleep(200000);
  AudioDeviceStop(dev, proc);
  AudioDeviceDestroyIOProcID(dev, proc);
  return 0;
}

// ---- permission identity ---------------------------------------------------
// macOS attributes a privacy prompt to the "responsible" process: normally the
// terminal, or node under launchd, neither of which carries our usage text, and
// a denied tap just delivers silence. Re-exec once as our own responsible
// process so the prompt names mac2roon. The user still has to approve it.
// The call is undocumented (LLDB and Qt Creator use it), hence dlsym; if it ever
// disappears we carry on under the parent's identity.
static void becomeResponsible(char **argv) {
  if (getenv("MAC2ROON_TAP_CHILD")) return;
  typedef int (*disclaim_fn)(posix_spawnattr_t *, int);
  disclaim_fn disclaim = (disclaim_fn)dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  if (!disclaim) return;
  char path[4096];
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) != 0) return;
  setenv("MAC2ROON_TAP_CHILD", "1", 1);
  posix_spawnattr_t attr;
  if (posix_spawnattr_init(&attr) != 0) return;
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETEXEC); // same pid, like exec()
  if (disclaim(&attr, 1) == 0) posix_spawn(NULL, path, NULL, &attr, argv, environ);
  posix_spawnattr_destroy(&attr); // only reached if the re-exec failed
}

// ---- output ----------------------------------------------------------------

static void writeAll(const uint8_t *p, size_t n) {
  while (n) {
    ssize_t w = write(STDOUT_FILENO, p, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) quit(0); // reader went away
    p += w;
    n -= (size_t)w;
  }
}

int main(int argc, char **argv) {
  @autoreleasepool {
    NSString *bundleID = @"com.apple.Music";
    BOOL all = NO, mute = YES, deviceStream = YES, subDevice = YES;
    pid_t pid = 0;
    NSString *dump = nil;
    double probe = 0;
    for (int i = 1; i < argc; i++) {
      NSString *arg = @(argv[i]);
      if ([arg isEqualToString:@"--all"]) all = YES;
      else if ([arg isEqualToString:@"--no-mute"]) mute = NO;
      else if ([arg isEqualToString:@"--mixdown"]) deviceStream = NO;
      else if ([arg isEqualToString:@"--no-subdevice"]) subDevice = NO;
      else if ([arg isEqualToString:@"--pid"] && i + 1 < argc) pid = atoi(argv[++i]);
      else if ([arg isEqualToString:@"--dump"] && i + 1 < argc) dump = @(argv[++i]);
      else if ([arg isEqualToString:@"--play"] && i + 1 < argc) return playFile(@(argv[++i]));
      else if ([arg isEqualToString:@"--bundle-id"] && i + 1 < argc) bundleID = @(argv[++i]);
      else if ([arg isEqualToString:@"--probe"] && i + 1 < argc) probe = atof(argv[++i]);
      else {
        fprintf(stderr, "usage: mac2roon-tap [--bundle-id ID | --all] [--no-mute] [--probe SECONDS]\n");
        return 2;
      }
    }
    if (probe > 0) mute = NO; // a measurement should not silence the Mac
    if (@available(macOS 14.2, *)) {
    } else {
      emit(@{@"event" : @"error", @"message" : @"process taps need macOS 14.2 or later"});
      return 1;
    }
    becomeResponsible(argv);
    signal(SIGPIPE, SIG_IGN);
    dispatch_queue_t control = dispatch_queue_create("mac2roon.control", DISPATCH_QUEUE_SERIAL);
    dispatch_queue_t io = dispatch_queue_create(
        "mac2roon.io", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,
                                                                QOS_CLASS_USER_INTERACTIVE, 0));
    static dispatch_source_t signals[2];
    int nums[2] = {SIGTERM, SIGINT};
    for (int i = 0; i < 2; i++) {
      signal(nums[i], SIG_IGN);
      signals[i] = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, (uintptr_t)nums[i], 0, control);
      dispatch_source_set_event_handler(signals[i], ^{ quit(0); });
      dispatch_resume(signals[i]);
    }

    AudioObjectID output = defaultOutput();
    NSString *outputUID = stringProperty(output, kAudioDevicePropertyDeviceUID);
    if (!outputUID) {
      emit(@{@"event" : @"error", @"message" : @"no default output device"});
      quit(1);
    }

    // 1. What to tap. A stereo mixdown always runs at 48 kHz, so macOS resamples
    //    anything else. Tapping the device's own stream delivers the exact samples
    //    (measured with scripts/verify-tap.mjs). It carries the device's channel
    //    count, so surround devices still need the mixdown.
    if (deviceStream) {
      NSNumber *first = objectList(output, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).firstObject;
      AudioStreamBasicDescription out = {0};
      AudioObjectPropertyAddress oa = addr(kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal);
      UInt32 outSize = sizeof(out);
      if (first) AudioObjectGetPropertyData(first.unsignedIntValue, &oa, 0, NULL, &outSize, &out);
      if (out.mChannelsPerFrame != 2) {
        deviceStream = NO;
        emit(@{@"event" : @"warning", @"message" : @"the output device is not stereo; using a 48 kHz mixdown, which is not bit-perfect"});
      }
    }
    NSArray<NSNumber *> *targets = @[];
    CATapDescription *desc;
    if (all) {
      desc = deviceStream
                 ? [[CATapDescription alloc] initExcludingProcesses:@[] andDeviceUID:outputUID withStream:0]
                 : [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:@[]];
    } else {
      for (int i = 0; i < 40 && !targets.count; i++) {
        targets = pid ? processForPID(pid) : processesFor(bundleID);
        if (!targets.count) usleep(250000); // app is still opening its audio
      }
      if (!targets.count) {
        emit(@{@"event" : @"error", @"message" : [bundleID stringByAppendingString:@" is not playing audio"]});
        return EXIT_NO_PROCESS;
      }
      desc = deviceStream
                 ? [[CATapDescription alloc] initWithProcesses:targets andDeviceUID:outputUID withStream:0]
                 : [[CATapDescription alloc] initStereoMixdownOfProcesses:targets];
    }
    desc.name = @"mac2roon";
    desc.UUID = [NSUUID UUID];
    if ([desc respondsToSelector:NSSelectorFromString(@"setPrivate:")])
      [desc setValue:@YES forKey:@"private"];
    // Start audible: without permission a tap is silent, and muting then would
    // leave the user with no sound anywhere. We mute after hearing real audio.
    desc.muteBehavior = CATapUnmuted;
    OSStatus s = AudioHardwareCreateProcessTap(desc, &gTap);
    if (s != noErr) fail(@"AudioHardwareCreateProcessTap", s);

    // 2. Private aggregate: the current output is the clock, the tap the input.
    NSDictionary *spec = @{
      @(kAudioAggregateDeviceNameKey) : @"mac2roon",
      @(kAudioAggregateDeviceUIDKey) : [NSUUID UUID].UUIDString,
      @(kAudioAggregateDeviceIsPrivateKey) : @YES,
      @(kAudioAggregateDeviceIsStackedKey) : @NO,
      @(kAudioAggregateDeviceMainSubDeviceKey) : outputUID,
      @(kAudioAggregateDeviceSubDeviceListKey) : subDevice ? @[ @{@(kAudioSubDeviceUIDKey) : outputUID} ] : @[],
      // NO: run even while the app is paused, so Roon's stream never stalls.
      @(kAudioAggregateDeviceTapAutoStartKey) : @NO,
      // Drift compensation resamples. The app plays on this same device, so the
      // clocks already match and leaving it off keeps samples untouched.
      @(kAudioAggregateDeviceTapListKey) : @[ @{
        @(kAudioSubTapUIDKey) : desc.UUID.UUIDString,
        @(kAudioSubTapDriftCompensationKey) : @NO,
      } ],
    };
    s = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)spec, &gAggregate);
    if (s != noErr) fail(@"AudioHardwareCreateAggregateDevice", s);

    // 3. The tap is the last input stream; earlier ones are the output device's
    //    own microphones (e.g. a headset).
    NSArray<NSNumber *> *streams = @[];
    for (int i = 0; i < 40 && !streams.count; i++) {
      streams = objectList(gAggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput);
      if (!streams.count) usleep(50000);
    }
    if (!streams.count) {
      emit(@{@"event" : @"error", @"message" : @"the tap did not appear as an input stream"});
      quit(1);
    }
    AudioObjectPropertyAddress fa = addr(kAudioStreamPropertyVirtualFormat, kAudioObjectPropertyScopeGlobal);
    AudioStreamBasicDescription fmt = {0};
    UInt32 size = sizeof(fmt);
    s = AudioObjectGetPropertyData(streams.lastObject.unsignedIntValue, &fa, 0, NULL, &size, &fmt);
    if (s != noErr) fail(@"reading the tap format", s);
    const UInt32 channels = fmt.mChannelsPerFrame;
    // The aggregate's rate is what IO really runs at; a tap's own format can lag.
    const Float64 rate = nominalRate(gAggregate) ?: fmt.mSampleRate;
    if (fmt.mFormatID != kAudioFormatLinearPCM || !(fmt.mFormatFlags & kAudioFormatFlagIsFloat) ||
        fmt.mBitsPerChannel != 32 || channels < 1 || channels > 2 || rate < 8000) {
      emit(@{@"event" : @"error", @"message" : @"unexpected tap format"});
      quit(1);
    }

    if (!m2r_ring_init(&gRing, (size_t)(rate * channels * RING_SECONDS))) return 1;

    // 4. IO callback: copy only, never block. First use shows the permission
    //    prompt, which holds this call until the user answers.
    emit(@{@"event" : @"authorizing"});
    s = AudioDeviceCreateIOProcIDWithBlock(
        &gProc, gAggregate, io,
        ^(const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *inTime,
          AudioBufferList *out, const AudioTimeStamp *outTime) {
          if (!in || !in->mNumberBuffers) return;
          const AudioBuffer *b = &in->mBuffers[in->mNumberBuffers - 1];
          if (!b->mData || b->mNumberChannels != channels) return;
          size_t n = b->mDataByteSize / sizeof(float);
          if (!m2r_ring_write(&gRing, b->mData, n)) atomic_fetch_add(&gDroppedFrames, n / channels);
        });
    if (s != noErr) fail(@"AudioDeviceCreateIOProcIDWithBlock", s);

    // Switch the microphone streams off so capturing never opens a mic.
    if (streams.count > 1) {
      size_t bytes = offsetof(AudioHardwareIOProcStreamUsage, mStreamIsOn) + streams.count * sizeof(UInt32);
      AudioHardwareIOProcStreamUsage *usage = calloc(1, bytes);
      usage->mIOProc = (void *)gProc;
      usage->mNumberStreams = (UInt32)streams.count;
      usage->mStreamIsOn[streams.count - 1] = 1;
      AudioObjectPropertyAddress ua = addr(kAudioDevicePropertyIOProcStreamUsage, kAudioObjectPropertyScopeInput);
      s = AudioObjectSetPropertyData(gAggregate, &ua, 0, NULL, (UInt32)bytes, usage);
      free(usage);
      if (s != noErr) fail(@"disabling microphone streams", s);
    }

    // 5. One WAV has one format, so any change means: exit and be run again.
    watch(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice, control, ^{
      if (defaultOutput() != output) restart(@"output-device");
    });
    dispatch_block_t rateCheck = ^{
      if (nominalRate(output) != rate || nominalRate(gAggregate) != rate) restart(@"sample-rate");
    };
    watch(output, kAudioDevicePropertyNominalSampleRate, control, rateCheck);
    watch(gAggregate, kAudioDevicePropertyNominalSampleRate, control, rateCheck);
    if (!all && !pid) {
      watch(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList, control, ^{
        NSArray *now = processesFor(bundleID);
        if (now.count && ![now isEqualToArray:targets]) restart(@"app-relaunched");
      });
    }

    s = AudioDeviceStart(gAggregate, gProc);
    if (s != noErr) fail(@"AudioDeviceStart", s);
    AudioStreamBasicDescription tapFmt = {0};
    AudioObjectPropertyAddress ta = addr(kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal);
    size = sizeof(tapFmt);
    AudioObjectGetPropertyData(gTap, &ta, 0, NULL, &size, &tapFmt);
    emit(@{
      @"event" : @"started",
      @"rate" : @(rate),
      @"channels" : @(channels),
      @"tapRate" : @(tapFmt.mSampleRate),
      @"streamRate" : @(fmt.mSampleRate),
      @"device" : stringProperty(output, kAudioObjectPropertyName) ?: @"",
    });

    // 6. Drain the ring on this thread.
    if (probe <= 0) {
      uint8_t header[M2R_WAV_HEADER_BYTES];
      m2r_wav_header(header, (uint32_t)rate, (uint16_t)channels);
      writeAll(header, sizeof(header));
    }
    enum { CHUNK = 4096 };
    static float samples[CHUNK];
    static uint8_t pcm[CHUNK * 3];
    m2r_stats stats = {0};
    const size_t keepMax = probe > 0 ? (size_t)(rate * channels * (probe + 1)) : 0;
    float *keep = keepMax ? malloc(keepMax * sizeof(float)) : NULL;
    size_t kept = 0;
    uint64_t total = 0, firstTotal = 0, reportedDrops = 0;
    double firstData = 0;
    bool heard = false, warned = false;
    for (;;) {
      size_t n = m2r_ring_read(&gRing, samples, CHUNK);
      double t = [NSProcessInfo processInfo].systemUptime;
      if (n) {
        total += n;
        if (!firstData) {
          firstData = t;
          firstTotal = total;
        }
        if (probe > 0) {
          m2r_stats_add(&stats, samples, n);
          size_t take = keep && n <= keepMax - kept ? n : 0;
          if (take) memcpy(keep + kept, samples, take * sizeof(float));
          kept += take;
        } else {
          for (size_t i = 0; i < n; i++) m2r_put_s24(pcm + i * 3, m2r_f32_to_s24(samples[i]));
          writeAll(pcm, n * 3);
        }
        if (!heard) {
          for (size_t i = 0; i < n && !heard; i++) heard = samples[i] != 0.0f;
          if (heard) {
            emit(@{@"event" : @"audio"});
            if (mute) {
              desc.muteBehavior = CATapMutedWhenTapped;
              AudioObjectPropertyAddress da = addr(kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal);
              s = AudioObjectSetPropertyData(gTap, &da, 0, NULL, sizeof(desc), &desc);
              if (s != noErr)
                emit(@{@"event" : @"warning", @"message" : [@"could not mute the Mac: " stringByAppendingString:osstatus(s)]});
            }
          } else if (!warned && total > (uint64_t)(rate * channels * NO_AUDIO_SECONDS)) {
            warned = true;
            emit(@{@"event" : @"no-audio"});
          }
        }
      } else {
        usleep(4000);
      }
      uint64_t drops = atomic_load(&gDroppedFrames);
      if (drops != reportedDrops) {
        emit(@{@"event" : @"dropped", @"frames" : @(drops - reportedDrops)});
        reportedDrops = drops;
      }
      if (probe > 0 && firstData && t - firstData >= probe) {
        if (dump && keep) [[NSData dataWithBytes:keep length:kept * sizeof(float)] writeToFile:dump atomically:NO];
        emit(@{
          @"event" : @"probe",
          @"rate" : @(rate),
          @"channels" : @(channels),
          @"wallSeconds" : @(t - firstData),
          @"audioSeconds" : @((double)(total - firstTotal) / channels / rate),
          @"droppedFrames" : @(drops),
          @"peak" : @(stats.peak),
          @"grid" : @(m2r_stats_grid(&stats)),
          @"offGridPercent" : @(stats.nonzero ? 100.0 * (double)stats.off24 / (double)stats.nonzero : 0.0),
          @"step" : @(keep ? m2r_find_step(keep, kept) * 8388608.0 : 0.0), // in 24-bit units
        });
        quit(0);
      }
    }
  }
}
