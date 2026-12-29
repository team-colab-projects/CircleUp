# Push delivery setup and device verification

Apply the core Prisma migrations and run core and notifications with `EVENT_BUS_ENABLED=true` and the same Redis URL and event prefix. Use persistent Redis in deployment. Set `NODE_ENV=production` and `FCM_PROJECT_ID` on notifications. Enable the Firebase Cloud Messaging API and grant the runtime service identity permission to send messages in that project. The service uses Google Application Default Credentials and refreshes access tokens automatically. For local development without a project ID, the mock logs accepted sends without delivering to devices.

## Client configuration

- **Web:** Set the `NEXT_PUBLIC_FIREBASE_*` variables shown in `apps/web/.env.example` in `apps/web/.env.local` using the Firebase web app configuration and public Web Push (VAPID) key. Restart the Next.js dev server after changing them; deployed builds must be rebuilt with those variables set. On the development machine, `http://localhost:3001` is a secure context for browser push. On a LAN IP or a deployed host, serve both the app and its gateway over HTTPS. In Profile settings → Notifications, select **Enable notifications**. The service worker is served from `/circleup-push.js`.
- **iOS and Android:** Register the native app ID `app.circleup.mobile` for each platform in the same Firebase project. Supply the native client files using `FIREBASE_ANDROID_GOOGLE_SERVICES_FILE` and `FIREBASE_IOS_GOOGLE_SERVICES_FILE`. For iOS, enable Push Notifications in the Apple app identifier and upload an APNs key to Firebase. Run `pnpm --filter @circleup/mobile exec expo prebuild --platform android` (or `--platform ios` on macOS) to apply the native config, then build and install the development client on a real device with `pnpm --filter @circleup/mobile android --device` or `pnpm --filter @circleup/mobile ios --device`. Run Metro with `--dev-client`, use a gateway reachable from the device, then select **Enable notifications** from Profile settings. Both platforms send Firebase registration tokens to the backend.

Expo SDK 54 uses React Native 0.81. Keep the two `@react-native-firebase` dependencies on the pinned version in `apps/mobile/package.json`; 27.2.0 fails the Android Kotlin build. When running Gradle directly for a release APK, set `NODE_ENV=production` for Expo's config task.

## Device verification

Use two accounts in the same circle and as accepted friends. Run on a supported desktop browser, Android, and iOS:

| Scenario | Expected result |
|---|---|
| Deny permission, then sign in again | No repeated prompt on sign-in and no new registration. The explicit action reports that permission is blocked. |
| Send a DM or circle message while the recipient is viewing that chat | The message appears in the chat without an extra alert. |
| Send while the recipient is elsewhere, app backgrounded, or app closed | One generic **New message** alert; tapping opens that exact chat after session restoration. |
| Retry the same message ID; edit or delete; mute Messages; block a member | No additional push for the retry, edit, or delete; no push to muted users or blocked group recipients. |
| Start a direct call while the recipient is active | A single in-app ring with Accept and Decline. |
| Start a direct call with the app backgrounded or closed | A short-lived alert. Opening it while ringing shows the in-app Accept and Decline actions. After the caller hangs up or the ring expires, the tap cannot offer Accept for that call. |
| Sign out and sign in as a different account on the same installation | The old account no longer delivers to that installation; stale taps do not open chats or calls for the new account. |
| One device succeeds and another gets a transient FCM error | The failed device is retried; the accepted delivery is not sent again. |
