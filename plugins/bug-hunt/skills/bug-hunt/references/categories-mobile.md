# Mobile app catalog

React Native/Expo, Flutter, Capacitor/Ionic (also attack the web catalogs: the UI is web) and native iOS/Android.
Logic is tested with the repo's runner (jest, flutter_test, XCTest, JUnit). Device/simulator only if it is already
running or the user asks; otherwise UI attacks are static with a calculation, or `unproven`.

## mobile-platform-layout
- Small screens (`mobile.small_ios_pt`, default 320×568 pt; `mobile.small_android_dp`, default 360×640 dp) and
  large phones/tablets; notch, dynamic island, gesture bar: content under the safe areas.
- Virtual keyboard covering the input or the submit button (`KeyboardAvoidingView`, `resizeToAvoidBottomInset`,
  `adjustResize`).
- System font scale at maximum (accessibility): clipped text, buttons growing off-screen.
- Dark mode, RTL if RTL languages exist, landscape.
- iOS vs Android differences in the touched code (`Platform.OS`, `Platform.select`, `defaultTargetPlatform`,
  permissions, Android back button, iOS back swipe).

## mobile-lifecycle-offline
- App to background and back: lost state, timers, sockets, tokens expired while in background.
- Flaky / no network: half-done requests, retries that duplicate, an offline queue resending twice, persisted cache
  belonging to another user.
- Process killed by the OS and restored: navigation and half-filled forms.
- App update with persisted data in an old format (storage migration).

## mobile-permissions
- Permission denied, denied forever, granted "while using", revoked from settings while the app is open; the flow
  without the permission (is there a fallback, or does it break?).

## mobile-navigation-deeplinks
- Deep link / universal link / notification opening a screen without its previous state or without a session;
  manipulated parameters (another resource's id); back button leaving the app or returning to an invalid screen.

## Shared with web
Forms, i18n, state/cache and network errors are attacked as in `categories-web.md`.
