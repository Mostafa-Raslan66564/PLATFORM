# Server, Web Push, and email setup

The app's in-app notification center remains unchanged. Background delivery uses the Node.js server, the shared Firebase Realtime Database inbox, a Service Worker, and VAPID. The browser accesses platform data only through the server's authenticated APIs; Firebase Admin SDK is the only application-data client.

## Configure Firebase and server authentication

1. Use Node.js 18 or newer and run `npm install`.
2. Create a Firebase service account for the server and keep its credentials outside the web root and source control. Configure either `FIREBASE_SERVICE_ACCOUNT_JSON` with the service-account JSON contents or `GOOGLE_APPLICATION_CREDENTIALS` with the path to a protected credential file. Google Cloud's attached service account is also supported.
3. Configure `FIREBASE_DATABASE_URL` to the Realtime Database URL. `PUSH_SYNC_DB_URL` is accepted as a legacy fallback for this setting.
4. Set `SESSION_SECRET` to at least 32 random characters. The server uses it to sign an `HttpOnly`, `SameSite=Strict` session cookie. Use HTTPS in production.
5. In Firebase Console, open Realtime Database **Rules**, replace the rules with the contents of [`database.rules.json`](./database.rules.json), and **Publish**. This denies all browser/client reads and writes. The server's Firebase Admin service account bypasses these client rules; therefore its credentials must remain private.
6. Generate a VAPID key pair with `npm run push:keys`, then configure these variables on the server:

   - `VAPID_PUBLIC_KEY`: generated public key.
   - `VAPID_PRIVATE_KEY`: generated private key; keep it on the server only.
   - `VAPID_SUBJECT`: a contact URI such as `mailto:admin@example.com`.
   - `PUSH_AUTH_SECRET`: at least 32 random characters used to sign short-lived device-registration tokens.
   - `PUSH_DATA_DIR`: optional private directory for device subscriptions and delivery state; defaults to `.qu-push-data` in the server user's home directory.

7. Start the server with `npm start`. Missing Firebase Admin credentials or a short/missing `SESSION_SECRET` are reported at startup and protected operations fail closed. Push subscriptions and delivery state are stored outside the web root and are not served as public assets.

Service-account credentials, SMTP credentials, VAPID private keys, and signing secrets must never be placed in `index.html`, browser storage, or a public repository. The Firebase database rules file only denies client access; it does not contain secrets.

## Enable a device

Sign in to the app, open the device settings, enter the account password, and select **تفعيل على هذا الجهاز**. The server verifies the password against the account credentials in the shared app database before associating the subscription with that account. The password is sent only to this server over HTTPS and is not retained.

The server polls the shared inbox every 15 seconds and sends newly added unread notifications to the account's registered devices. Existing inbox messages are not replayed the first time the server starts. Notifications created while the server is offline are picked up after it returns, provided they remain in the inbox. Each notification's email copy has a separate delivery key to avoid resending that copy on later polls.

Push registration and polling use the server's Firebase Admin connection to `/qu/data`; no browser request to the Firebase REST API is needed.

## Test both channels

1. **In-app:** Sign in, open the notification center, and choose **إشعار تجريبي**. Confirm the notification appears in the list and unread badge; open it, mark all read, and clear the inbox to verify those existing controls.
2. **Background push:** In **الأجهزة**, enter the account password and choose **تفعيل على هذا الجهاز**. Confirm the browser permission is granted and the page reports success. Trigger a notification for that same account from another signed-in device, then close or background the recipient tab. The Node server checks the shared inbox within about 15 seconds and sends a Web Push notification. Click it to reopen the app and route to the relevant notification.

The browser must support Push API and Service Workers. Some mobile browsers require the site to be installed as a home-screen app, and browser/OS battery policies can affect delivery while the entire browser is closed.

## Configure email delivery and verification

The server uses Nodemailer and the configured SMTP account for admin login codes, email verification codes, requested email messages, and a copy of each successfully delivered phone notification.

Set these variables in the server environment (never in `index.html`):

- `SMTP_HOST`: SMTP server hostname.
- `SMTP_PORT`: SMTP port, commonly `465` for implicit TLS or `587` for STARTTLS.
- `SMTP_SECURE`: `true` for implicit TLS (normally port 465); otherwise `false`.
- `SMTP_USER` and `SMTP_PASS`: SMTP account credentials.
- `MAIL_FROM`: verified sender address, optionally formatted as `Platform <no-reply@example.com>`.
- `SITE_URL`: public HTTPS origin of the platform, without a trailing slash; used for logo and notification links.
- `EMAIL_OTP_SECRET`: at least 32 random characters used to HMAC email-verification and password-reset codes.
- `FIREBASE_DATABASE_URL`: shared Firebase Realtime Database URL. Firebase Admin authentication is configured separately as described above.
- `EMAIL_ALLOWED_RECIPIENTS`: optional comma-separated allowlist of verified email addresses that the owner's generic send endpoint may target. The owner may always test/send to their own verified address.

`POST /api/email/send` accepts JSON with `to`, `subject`, and either `text` or `html`. It requires an approved, email-verified owner session, enforces same-origin requests, allows only the owner's verified address or an address on `EMAIL_ALLOWED_RECIPIENTS` that is itself verified in the platform, and is limited to five attempts per owner/IP per hour. SMTP sender details come only from server configuration.

Email verification requests require the current account email and password, and send a six-digit code to the new/registered address. Codes expire after 10 minutes, allow at most five attempts, and can only be used once. Admin login similarly requires the password and a six-digit code. If SMTP or the OTP secret is not configured, these flows fail closed.

### Test email flows

1. Start the server with the Firebase, SMTP, `SITE_URL`, `SESSION_SECRET`, and `EMAIL_OTP_SECRET` settings above. Sign in as the owner in the app.
2. While signed in, open the browser developer console on the same site and run this same-origin test (replace the address with your own verified/allowlisted address):

   ```js
   fetch('/api/email/test', {
     method: 'POST',
     headers: { 'Content-Type': 'application/json' },
     body: JSON.stringify({ to: 'you@example.com' })
   }).then(async response => ({ status: response.status, body: await response.json() }))
     .then(console.log);
   ```

   The route sends a real test email and reports SMTP configuration/connection errors explicitly. Check inbox and spam folders.
3. Log in using an admin/official account. Confirm its login code arrives, enter it, then confirm a second use of the same code is rejected.
4. Log in using an account whose `emailVerified` field is not `true`. The app should block protected data until you enter an address, request a code, and verify it. Confirm the account record shows the new email and `emailVerified: true`.
5. Trigger a notification for an account with an active Web Push subscription. Confirm both the phone notification and its email copy arrive. Repeated polling of the same notification should not send another email copy.

Do not test `/api/email/send` by making an unauthenticated PowerShell request: it intentionally requires the owner's browser session. All test messages should go only to an address you control.

## Account approval and password recovery

Self-registered accounts, newly added student accounts, and newly imported student records receive `accountStatus: "pending_approval"`. The owner approves or rejects them from the student list. Rejected and pending accounts are denied at password login, QR login, biometric login, saved-account switching, and session restoration; the server also checks approval for admin MFA, email verification, password reset, and push registration. Existing records without `accountStatus` remain approved for backward compatibility.

Password recovery uses `POST /api/password-reset/request` to send a six-digit OTP to the email already registered on an approved account, then `POST /api/password-reset/verify` to replace the password credential. Verifying this code also confirms that email address. Codes use `EMAIL_OTP_SECRET`, expire after 10 minutes, and allow at most five attempts. Changing a password while signed in still requires the current password.

Test by registering an account and confirming that its record is pending and login is blocked; approve it from the owner account and confirm login succeeds; then reject it and confirm login and restored sessions are blocked. For recovery, use an approved account with a verified email, request a code, set a new password, and confirm the old password no longer works.

**Deployment security boundary:** the browser does not read or write Firebase directly. `database.rules.json` blocks all direct client access; protected `/api/data` and account-management routes require a server-signed session and recheck approval status, and data routes also require verified email. Deploy the Firebase rules and configure Firebase Admin before relying on this boundary. Do not expose the service-account credentials or run the server with an overly privileged/untrusted credential.
