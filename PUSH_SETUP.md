# Web Push setup

The app's in-app notification center remains unchanged. Background delivery uses the existing Node.js server, the app's shared Firebase Realtime Database inbox, a Service Worker, and VAPID.

## Configure the server

1. Use Node.js 18 or newer, then run `npm install`.
2. Generate a VAPID key pair with `npm run push:keys`.
3. Configure these environment variables on the server:

   - `VAPID_PUBLIC_KEY`: generated public key.
   - `VAPID_PRIVATE_KEY`: generated private key; keep it on the server only.
   - `VAPID_SUBJECT`: a contact URI such as `mailto:admin@example.com`.
   - `PUSH_AUTH_SECRET`: at least 32 random characters used to sign short-lived device-registration tokens.
   - `PUSH_SYNC_DB_URL`: optional; defaults to the same Firebase Realtime Database URL used by the app.
   - `PUSH_SYNC_DB_TOKEN`: optional Firebase access token when the database requires authenticated reads.
   - `PUSH_DATA_DIR`: optional private directory for device subscriptions and delivery state; defaults to `.qu-push-data` in the server user's home directory.

4. Start the server with `npm start`. Push subscriptions and delivery state are stored outside the web root and are not served as public assets.

VAPID private keys and the token-signing secret must never be placed in `index.html`, browser storage, or a public repository. Use HTTPS in production; `localhost` is supported for development.

## Enable a device

Sign in to the app, open the device settings, enter the account password, and select **تفعيل على هذا الجهاز**. The server verifies the password against the account credentials in the shared app database before associating the subscription with that account. The password is sent only to this server over HTTPS and is not retained.

The server polls the shared inbox every 15 seconds and sends newly added unread notifications to the account's registered devices. Existing inbox messages are not replayed the first time the server starts. Notifications created while the server is offline are picked up after it returns, provided they remain in the inbox.

If account verification fails, make sure the password has been set and synchronized to the shared database, and that the server can read `/qu/data.json`. Push subscriptions and delivery state are stored separately from app data.

## Test both channels

1. **In-app:** Sign in, open the notification center, and choose **إشعار تجريبي**. Confirm the notification appears in the list and unread badge; open it, mark all read, and clear the inbox to verify those existing controls.
2. **Background push:** In **الأجهزة**, enter the account password and choose **تفعيل على هذا الجهاز**. Confirm the browser permission is granted and the page reports success. Trigger a notification for that same account from another signed-in device, then close or background the recipient tab. The Node server checks the shared inbox within about 15 seconds and sends a Web Push notification. Click it to reopen the app and route to the relevant notification.

The browser must support Push API and Service Workers. Some mobile browsers require the site to be installed as a home-screen app, and browser/OS battery policies can affect delivery while the entire browser is closed.
