// mac2roon in the menu bar: click to send Apple Music to Roon or keep it on this
// Mac. Right-click (or Control-click) for the state and a few commands.
//
//   mac2roon [--port 4747] [--check]
//
// It only talks to the mac2roon service on this Mac (src/control.mjs).
#import <AppKit/AppKit.h>

static NSString *const kService = @"com.diro.mac2roon";
static BOOL gChinese;
static NSString *T(NSString *en, NSString *zh) { return gChinese ? zh : en; }

@interface App : NSObject <NSApplicationDelegate>
@property(nonatomic) NSInteger port;
@property(nonatomic) NSStatusItem *item;
@property(nonatomic) NSURLSession *session;
@property(nonatomic) NSDictionary *state; // nil: the service doesn't answer
@property(nonatomic) NSUInteger request;  // newest request; older answers are stale
@end

@implementation App

- (NSString *)servicePlist {
  return [NSHomeDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"Library/LaunchAgents/%@.plist", kService]];
}

- (void)applicationDidFinishLaunching:(NSNotification *)note {
  NSURLSessionConfiguration *c = [NSURLSessionConfiguration ephemeralSessionConfiguration];
  c.timeoutIntervalForRequest = 4;
  c.connectionProxyDictionary = @{};
  self.session = [NSURLSession sessionWithConfiguration:c delegate:nil delegateQueue:NSOperationQueue.mainQueue];
  self.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSSquareStatusItemLength];
  NSStatusBarButton *b = self.item.button;
  b.target = self;
  b.action = @selector(clicked:);
  [b sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
  [self show];
  [self refresh];
  NSTimer *t = [NSTimer timerWithTimeInterval:3 target:self selector:@selector(refresh) userInfo:nil repeats:YES];
  t.tolerance = 1;
  [NSRunLoop.mainRunLoop addTimer:t forMode:NSRunLoopCommonModes];
}

// ---- talking to the service --------------------------------------------------

- (void)ask:(NSString *)method query:(NSString *)query then:(void (^)(void))then {
  NSString *s = [NSString stringWithFormat:@"http://127.0.0.1:%ld/control%@", (long)self.port, query];
  NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:s]];
  r.HTTPMethod = method;
  [r setValue:@"1" forHTTPHeaderField:@"X-mac2roon"];
  NSUInteger mine = ++self.request;
  [[self.session dataTaskWithRequest:r
                   completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
                     if (mine != self.request) return;
                     id json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
                     BOOL ok = [json isKindOfClass:NSDictionary.class] && json[@"enabled"];
                     self.state = ok ? json : nil;
                     [self show];
                     if (then) then();
                   }] resume];
}

- (void)refresh {
  [self ask:@"GET" query:@"" then:nil];
}

- (BOOL)enabled {
  return [self.state[@"enabled"] boolValue];
}

- (void)turn:(BOOL)on then:(void (^)(void))then {
  NSMutableDictionary *s = [self.state mutableCopy]; // show it at once
  s[@"enabled"] = @(on);
  self.state = s;
  [self show];
  [self ask:@"POST" query:on ? @"?on=1" : @"?on=0" then:then];
}

// ---- what the user sees ------------------------------------------------------

- (NSString *)zoneName {
  id z = self.state[@"zone"];
  return [z isKindOfClass:NSString.class] ? z : @"Roon";
}

- (NSString *)summary {
  if (!self.state) return T(@"mac2roon is not running", @"mac2roon 沒有在執行");
  if (!self.enabled) return T(@"Apple Music plays on this Mac", @"Apple Music 在這台 Mac 播放");
  if ([self.state[@"streaming"] boolValue])
    return [NSString stringWithFormat:T(@"Playing in %@", @"正在「%@」播放"), self.zoneName];
  if ([self.state[@"error"] boolValue]) return [NSString stringWithFormat:@"Roon: %@", self.state[@"status"]];
  return [NSString stringWithFormat:T(@"Will play in %@", @"播放時會送到「%@」"), self.zoneName];
}

- (NSImage *)icon {
  NSString *name = self.enabled ? @"hifispeaker.fill" : @"laptopcomputer";
  NSImage *i = [NSImage imageWithSystemSymbolName:name accessibilityDescription:self.summary];
  i.template = YES;
  return i;
}

- (void)show {
  self.item.button.image = self.icon;
  self.item.button.appearsDisabled = !self.state;
  self.item.button.toolTip =
      self.state ? [self.summary stringByAppendingString:T(@"\nClick to switch", @"\n點一下切換")] : self.summary;
}

- (void)clicked:(id)sender {
  NSEvent *e = NSApp.currentEvent;
  BOOL menu = e.type == NSEventTypeRightMouseUp || (e.modifierFlags & NSEventModifierFlagControl);
  if (!menu && self.state) return [self turn:!self.enabled then:nil];
  self.item.menu = self.menu; // only while it is open, or a click would never reach us
  [self.item.button performClick:nil];
  self.item.menu = nil;
}

- (NSMenuItem *)add:(NSString *)title action:(SEL)action to:(NSMenu *)menu {
  NSMenuItem *i = [menu addItemWithTitle:title action:action keyEquivalent:@""];
  i.target = self;
  return i;
}

- (NSMenu *)menu {
  NSMenu *m = [NSMenu new];
  m.autoenablesItems = NO;
  [self add:self.summary action:nil to:m].enabled = NO;
  id behind = self.state[@"behind"];
  if (self.enabled && [behind isKindOfClass:NSNumber.class])
    [self add:[NSString stringWithFormat:T(@"%.1f s behind Apple Music", @"比 Apple Music 慢 %.1f 秒"), [behind doubleValue]]
        action:nil
            to:m].enabled = NO;
  [m addItem:NSMenuItem.separatorItem];
  if (self.state) {
    NSString *to = [NSString stringWithFormat:T(@"Send to %@", @"送到「%@」"), self.zoneName];
    [self add:to action:@selector(turnOn) to:m].state = self.enabled ? NSControlStateValueOn : NSControlStateValueOff;
    [self add:T(@"Play on This Mac", @"在這台 Mac 播放") action:@selector(turnOff) to:m].state =
        self.enabled ? NSControlStateValueOff : NSControlStateValueOn;
  } else if ([NSFileManager.defaultManager fileExistsAtPath:self.servicePlist]) {
    [self add:T(@"Start mac2roon", @"啟動 mac2roon") action:@selector(startService) to:m];
  }
  [m addItem:NSMenuItem.separatorItem];
  // Quitting only removes the icon, so say what goes on without it.
  [self add:T(@"Quit Menu Bar Icon", @"結束選單列圖示") action:@selector(quit) to:m];
  return m;
}

- (void)turnOn { [self turn:YES then:nil]; }
- (void)turnOff { [self turn:NO then:nil]; }
- (void)quit { [NSApp terminate:nil]; }

- (void)startService {
  NSTask *t = [NSTask new];
  t.executableURL = [NSURL fileURLWithPath:@"/bin/launchctl"];
  t.arguments = @[ @"bootstrap", [NSString stringWithFormat:@"gui/%u", getuid()], self.servicePlist ];
  NSError *error = nil;
  if (![t launchAndReturnError:&error]) NSLog(@"launchctl: %@", error);
}

// ---- self-check, for CI --------------------------------------------------------

- (void)printState:(NSString *)when {
  NSMutableArray *titles = [NSMutableArray array];
  for (NSMenuItem *i in self.menu.itemArray)
    if (!i.separatorItem) [titles addObject:[(i.state == NSControlStateValueOn ? @"* " : @"") stringByAppendingString:i.title]];
  printf("%s: enabled=%d icon=%s menu=[%s]\n", when.UTF8String, self.enabled, self.icon ? "ok" : "MISSING",
         [titles componentsJoinedByString:@" | "].UTF8String);
}

- (void)check {
  [self ask:@"GET" query:@"" then:^{
    [self printState:@"start"];
    BOOL before = self.enabled;
    if (!self.state || !self.icon) exit(1);
    [self turn:!before then:^{
      [self printState:@"switched"];
      if (!self.state || self.enabled == before || !self.icon) exit(1);
      [self turn:before then:^{
        [self printState:@"back"];
        exit(self.state && self.enabled == before ? 0 : 1);
      }];
    }];
  }];
}

@end

int main(int argc, const char **argv) {
  @autoreleasepool {
    App *app = [App new];
    app.port = 4747;
    BOOL check = NO;
    for (int i = 1; i < argc; i++) {
      if (!strcmp(argv[i], "--check")) check = YES;
      else if (!strcmp(argv[i], "--port") && i + 1 < argc) app.port = atoi(argv[++i]);
    }
    gChinese = [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"];
    NSApplication *a = NSApplication.sharedApplication;
    a.activationPolicy = NSApplicationActivationPolicyAccessory;
    a.delegate = app;
    if (check) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [app check]; });
    [a run];
  }
  return 0;
}
