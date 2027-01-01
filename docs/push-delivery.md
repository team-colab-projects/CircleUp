# CircleUp notifications

CircleUp sends standard Web Push using its own VAPID keys and the browser's subscription. It does not require a Firebase project, API credentials, or SDK. Chrome and other browsers choose their own delivery services.

## Configure

1. Apply the core and notifications database migrations. Set `EVENT_BUS_ENABLED=true` in both services and use the same Redis URL and event prefix.
2. Generate a VAPID key pair once with `pnpm --filter @circleup/notifications exec web-push generate-vapid-keys`. Keep the same pair across restarts. Store the private key only in the notifications server environment.
3. In `services/notifications/.env`, set `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, and `WEB_PUSH_VAPID_SUBJECT` (a `mailto:` or HTTPS contact URI). In `apps/web/.env.local`, set `NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY` to the matching public key.
4. Restart the notifications and web services. Use `http://localhost:3001` on the dev machine or HTTPS on a LAN or deployed host. For HTTPS, serve the gateway over HTTPS as well. In Profile settings → Notifications, select **Enable notifications**.

Existing token-based installations must register a new browser subscription. The browser button shows **Notifications enabled** after successful registration.

## Android

The first launch requests notifications, camera, microphone and foreground location. Background location stays tied to active sharing. Without Firebase, signed-in foreground clients check the inbox every eight seconds and post local alerts for new, unmuted items. The first successful poll establishes a baseline.

For background delivery, register Android package `app.circleup.mobile` with Firebase and put the matching `google-services.json` in `apps/mobile/` before prebuild. On the notifications server set `FCM_PROJECT_ID` and `GOOGLE_APPLICATION_CREDENTIALS` (path to a server-only service account file with FCM send access), or use Application Default Credentials for that project. For local development, save the server key as `services/notifications/secrets/firebase-admin.json` (Git-ignored) and set `GOOGLE_APPLICATION_CREDENTIALS=./secrets/firebase-admin.json` when running from the notifications service directory. Keep the key out of mobile and web builds. Enable the Firebase Cloud Messaging HTTP v1 API. Restart the core, web and notifications services after rebuilding shared packages.

Run from the project root in PowerShell.

```powershell
pnpm install --frozen-lockfile
pnpm --filter @circleup/common build
pnpm --filter @circleup/mobile exec expo prebuild --platform android --no-install
Set-Location apps/mobile/android
.\gradlew.bat assembleRelease
adb install -r app/build/outputs/apk/release/app-release.apk
```

Sign in on the rebuilt app and allow notifications. Send a new DM from another account with the app in the background. Tap the alert and verify the conversation opens. Test muted messages and sign-out as well. iOS uses the foreground fallback only.

New chat events include the sender, group name when applicable and up to 180 characters of message text. These previews travel through the event queue and notification inbox and may appear on lock screens.

## Verify

- Deny notification permission; signing in again should not prompt. The explicit Enable action explains how to unblock it.
- Send a DM or group message while the recipient is viewing that chat. There should be no additional notification.
- With the tab hidden or closed, send a message and verify the sender, group (when applicable) and message preview. Tap it to open the right chat.
- Start a direct call. A foreground user should see the existing ring. A background notification tap should show Accept only while the call is still ringing.
- Sign out and switch accounts in the browser. Old account notifications should no longer display or open a conversation.
- Retry a message ID, edit or delete a message, or mute Messages. No additional push should arrive.
