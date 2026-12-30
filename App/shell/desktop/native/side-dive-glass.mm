#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <node_api.h>

// Electron owns the window. Use the registered content view only, never
// dereference an address that JavaScript supplied as a native handle.
static NSView *RegisteredContent(napi_env env, napi_value handle) {
  bool buffer = false;
  size_t length = 0;
  void *bytes = nullptr;
  void *address = nullptr;
  if (![NSThread isMainThread] || napi_is_buffer(env, handle, &buffer) != napi_ok || !buffer ||
      napi_get_buffer_info(env, handle, &bytes, &length) != napi_ok || length != sizeof(address) || !bytes) return nil;
  std::memcpy(&address, bytes, sizeof(address));
  if (!address) return nil;
  for (NSWindow *window in NSApp.windows) {
    NSView *view = window.contentView;
    if ((__bridge void *)view == address) return view;
  }
  return nil;
}

static NSView *PanelContent(napi_env env, napi_value handle) {
  NSView *view = RegisteredContent(env, handle);
  return view && !view.window.opaque ? view : nil;
}

// Showing a regular window in an inactive application can place it behind
// the current document. Raise this one ordinary window once, without
// activating the application, changing its level or moving keyboard focus.
static napi_value OrderCanvas(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    bool ordered = false;
    @try {
      size_t count = 2;
      napi_value args[2];
      double number = 0;
      if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) == napi_ok && count == 2 &&
          napi_get_value_double(env, args[1], &number) == napi_ok && number > 0 && number <= UINT32_MAX) {
        NSView *host = RegisteredContent(env, args[0]);
        NSWindow *window = host.window;
        if (window && window.windowNumber == number && window.isVisible && !window.isMiniaturized &&
            window.level == NSNormalWindowLevel && ![window isKindOfClass:[NSPanel class]] &&
            !window.attachedSheet && !window.parentWindow && !window.sheetParent &&
            !(window.styleMask & NSWindowStyleMaskNonactivatingPanel)) {
          [window orderFrontRegardless];
          ordered = true;
        }
      }
    } @catch (NSException *exception) {
      ordered = false;
    }
    napi_value result;
    napi_get_boolean(env, ordered, &result);
    return result;
  }
}

// Input, status, clear action and network warning, in the order sent by the panel preload.
static constexpr unsigned surfaceCount = 4;
static char glassKeys[surfaceCount];

static bool UpdateSurface(napi_env env, napi_callback_info info) {
#if defined(__MAC_OS_X_VERSION_MAX_ALLOWED) && __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
  if (@available(macOS 26, *)) {
    size_t count = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2) return false;
    NSView *host = PanelContent(env, args[0]);
    uint32_t length = 0;
    if (!host || napi_get_array_length(env, args[1], &length) != napi_ok || length != 4 * surfaceCount) return false;
    double values[4 * surfaceCount] = {};
    for (unsigned i = 0; i < length; ++i) {
      napi_value x;
      if (napi_get_element(env, args[1], i, &x) != napi_ok ||
          napi_get_value_double(env, x, &values[i]) != napi_ok ||
          !std::isfinite(values[i]) || values[i] < 0 || values[i] > 1024) return false;
    }
    for (unsigned i = 0; i < surfaceCount; ++i) {
      double *v = values + 4 * i;
      NSGlassEffectView *view = objc_getAssociatedObject(host, &glassKeys[i]);
      if (v[2] <= 0 || v[3] <= 0) {
        view.hidden = YES;
        continue;
      }
      if (!view) {
        view = [[NSGlassEffectView alloc] initWithFrame:NSZeroRect];
        [view setAccessibilityElement:NO];
        [host addSubview:view positioned:NSWindowBelow relativeTo:nil];
        objc_setAssociatedObject(host, &glassKeys[i], view, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      }
      const NSSize size = host.bounds.size;
      const CGFloat width = std::min(v[2], std::max(0.0, size.width - v[0]));
      const CGFloat height = std::min(v[3], std::max(0.0, size.height - v[1]));
      const CGFloat y = host.isFlipped ? v[1] : size.height - v[1] - height;
      view.frame = NSMakeRect(v[0], y, width, height);
      view.cornerRadius = std::min(i == 1 ? 14.0 : 18.0, height / 2);
      view.hidden = NO;
    }
    return true;
  }
#endif
  return false;
}

static napi_value Update(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    bool applied = false;
    @try {
      applied = UpdateSurface(env, info);
    } @catch (NSException *exception) {
      applied = false;
    }
    napi_value result;
    napi_get_boolean(env, applied, &result);
    return result;
  }
}

// Keep an application instance, never an externally supplied PID or path.
// A different foreground application invalidates the old destination, even
// when our nonactivating panel still reports itself as the key window.
@interface MMSideDiveFocus : NSObject
@property(nonatomic, strong) NSRunningApplication *previous;
@property(nonatomic, strong) NSRunningApplication *menuOwner;
@end

@implementation MMSideDiveFocus
- (instancetype)init {
  if ((self = [super init])) {
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(activated:)
      name:NSWorkspaceDidActivateApplicationNotification object:nil];
  }
  return self;
}
- (void)dealloc {
  [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
}
- (void)activated:(NSNotification *)notice {
  NSRunningApplication *app = notice.userInfo[NSWorkspaceApplicationKey];
  if (!app || (![app isEqual:NSRunningApplication.currentApplication] && ![app isEqual:self.previous]))
    self.previous = nil;
  if (![app isEqual:self.menuOwner]) self.menuOwner = nil;
}
@end

static char focusKey;

// A privacy deep link can put the Settings page in front of its open panel.
// Use only on-screen window metadata here. Neither accessibility access nor
// a screen capture is available as a prerequisite for the permission guide.
static NSRunningApplication *VisibleSystemSettings(bool requireDialog) {
  NSRunningApplication *settings =
    [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.systempreferences"].firstObject;
  if (!settings || settings.hidden || settings.terminated) return nil;
  NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
  // The picker can drop from modal to normal level when Settings loses focus.
  // Match the same minimum size as SystemSettingsWindowWatch to skip overlays.
  unsigned count = 0;
  for (NSDictionary *info in windows) {
    if ([info[(id)kCGWindowOwnerPID] intValue] != settings.processIdentifier) continue;
    int layer = [info[(id)kCGWindowLayer] intValue];
    if (layer != kCGNormalWindowLevel && layer != kCGModalPanelWindowLevel) continue;
    CGRect bounds;
    NSDictionary *raw = info[(id)kCGWindowBounds];
    if (!raw || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)raw, &bounds) ||
        bounds.size.width < 500 || bounds.size.height < 400) continue;
    if (++count >= (requireDialog ? 2u : 1u)) return settings;
  }
  return nil;
}

static bool HandleFocus(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value args[1];
  void *data = nullptr;
  if (napi_get_cb_info(env, info, &count, args, nullptr, &data) != napi_ok || count != 1 || !data) return false;
  NSView *host = PanelContent(env, args[0]);
  NSWindow *window = host.window;
  if (!host || !window || !(window.styleMask & NSWindowStyleMaskNonactivatingPanel)) return false;
  MMSideDiveFocus *record = objc_getAssociatedObject(host, &focusKey);
  if (!record) {
    record = [[MMSideDiveFocus alloc] init];
    objc_setAssociatedObject(host, &focusKey, record, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
  NSRunningApplication *current = NSRunningApplication.currentApplication;
  NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
  bool own = [current isEqual:front];
  const char *command = static_cast<const char *>(data);
  if (std::strcmp(command, "rememberFocus") == 0) {
    if (!(own && window.isKeyWindow && NSApp.keyWindow == window)) {
      record.previous = front && !own && !front.terminated && !front.hidden ? front : nil;
    }
    return record.previous != nil;
  }
  if (std::strcmp(command, "canRecallAfterDrag") == 0) {
    // The original foreground application must still own the desktop.
    // Check only our own windows for modal UI. Do not activate anything.
    if (!front || own || front.hidden || front.terminated || ![front isEqual:record.previous] ||
        !window.visible || window.miniaturized || window.isKeyWindow || NSApp.keyWindow || NSApp.modalWindow)
      return false;
    for (NSWindow *other in NSApp.windows)
      if (other.attachedSheet || (other.visible && other.sheetParent)) return false;
    return true;
  }
  if (std::strcmp(command, "beginMenu") == 0) {
    record.menuOwner = front;
    return front != nil;
  }
  if (std::strcmp(command, "ownsMenu") == 0)
    return front && !front.terminated && [front isEqual:record.menuOwner];
  NSRunningApplication *previous = nil;
  if (std::strcmp(command, "returnFocus") == 0) {
    previous = record.previous;
    record.previous = nil;
  } else if (std::strcmp(command, "returnToSettings") == 0 || std::strcmp(command, "returnToSettingsDialog") == 0) {
    previous = VisibleSystemSettings(std::strcmp(command, "returnToSettingsDialog") == 0);
    if (previous && [previous isEqual:front] && window.isKeyWindow) {
      [window resignKeyWindow];
      return true;
    }
  } else return false;
  if (!own || !NSApp.active || NSApp.keyWindow != window || !window.isKeyWindow || !window.visible ||
      window.attachedSheet || NSApp.modalWindow || !previous || [previous isEqual:current] ||
      previous.terminated || previous.hidden) return false;
  if (@available(macOS 14, *)) {
    [NSApp yieldActivationToApplication:previous];
    return [previous activateFromApplication:current options:0];
  }
  return [previous activateWithOptions:0];
}

static napi_value Focus(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    bool ok = false;
    @try {
      ok = HandleFocus(env, info);
    } @catch (NSException *exception) {
      ok = false;
    }
    napi_value result;
    napi_get_boolean(env, ok, &result);
    return result;
  }
}

static napi_value Init(napi_env env, napi_value exports) {
  const napi_property_descriptor canvas = {"orderCanvas", nullptr, OrderCanvas, nullptr, nullptr, nullptr, napi_default, nullptr};
  napi_define_properties(env, exports, 1, &canvas);
  const napi_property_descriptor method = {"update", nullptr, Update, nullptr, nullptr, nullptr, napi_default, nullptr};
  napi_define_properties(env, exports, 1, &method);
  for (const char *command : {"rememberFocus", "returnFocus", "beginMenu", "ownsMenu", "canRecallAfterDrag",
                             "returnToSettings", "returnToSettingsDialog"}) {
    const napi_property_descriptor focus = {
      command, nullptr, Focus, nullptr, nullptr, nullptr, napi_default, const_cast<char *>(command)
    };
    napi_define_properties(env, exports, 1, &focus);
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
