# Quail Hollow Client Portal: security summary

Prepared by DubLow Digital for Quail Hollow Accounting Services LLC's Written Information
Security Program (WISP) under the FTC Safeguards Rule (16 CFR Part 314). It describes how the
client portal protects customer information, what is stored where, and what Quail Hollow's
Qualified Individual should review. Last updated November 13, 2026 (Phase 1 build).

## 1. What the portal does

Clients (and the people they approve) sign in with Google, Microsoft, a passkey, or a password
plus an authenticator app, see the documents Quail Hollow has
requested, and send each one by photo, multi-page scan, or file. Files go directly from the
client's browser into that client's folder in Quail Hollow's own Microsoft 365 SharePoint.
Aleida (and DubLow for support) manage clients and requests from an admin area that requires a
Microsoft work account.

## 2. Where customer information lives

| Data                                                                          | Where                                     | Notes                                                                                        |
| ----------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| Uploaded documents (IDs, W-2s, returns, statements)                           | Quail Hollow's SharePoint (Microsoft 365) | Never stored on the portal's servers or database. Encrypted at rest by Microsoft.            |
| Client profile: name, email, phone, entity types, folder link                 | Supabase Postgres (US East)               | Encrypted at rest (AES-256) and in transit. No SSNs, account numbers or document contents.   |
| Request records: document type, tax year, business name, notes, status, dates | Supabase Postgres                         | Staff are told not to put SSNs or account numbers in notes.                                  |
| Upload records: final filename, size, type, page count, SharePoint item ID    | Supabase Postgres                         | Metadata only.                                                                               |
| Audit log: who did what, when, IP address, browser type                       | Supabase Postgres                         | IDs and event types only; append-only.                                                       |
| Sign-in codes                                                                 | Supabase Auth                             | Expire after 10 minutes; single use.                                                         |
| Approved users: name, email, role, last sign-in time and method               | Supabase Postgres                         | Visible to the same client's approved users (not to other clients).                          |
| Passwords, authenticator keys, passkey public keys                            | Supabase Auth                             | Passwords hashed (bcrypt). Passkeys store only a public key. Never in portal tables.         |
| Links to the client's Notion record and Lead Alchemist contact (IDs only)     | Supabase Postgres                         | Admin-only columns; clients cannot read them.                                                |
| Client name, email, phone, client type and portal status (copies)             | Notion CRM and Lead Alchemist             | Sent through the quail-hollow-sync service. No documents, SSNs, notes or upload details.     |
| Form questions (for example the Dependent Card)                               | Supabase Postgres                         | The questions only, no answers.                                                              |
| Rows Quail Hollow fills in before sending a form (check #, date, amount)      | Supabase Postgres                         | Admin and server only; clients cannot read the column. Removed when Aleida accepts the form. |
| Form drafts (answers saved so a client can finish later)                      | Supabase Postgres                         | Never SSNs or answers marked Protected. Server only. Removed on accept or cancel.            |
| Submitted forms, SSNs included                                                | Quail Hollow's SharePoint                 | Built as a PDF in the client's browser and sent like any upload. Never on our servers.       |
| Secrets (API keys, app credentials)                                           | Vercel encrypted environment variables    | Never in source code.                                                                        |

## 3. How files travel

1. The client's browser asks the portal to start an upload. The portal checks the client's
   session, that the request belongs to them and is open, and that the file type and size are
   allowed for that document.
2. The portal decides the filename (for example `JSmith_W2_2025_2026-11-12.pdf`) and the folder.
   The client cannot choose either.
3. The portal asks Microsoft for a one-time upload link scoped to that single file and gives it
   to the browser. The link is never saved or logged.
4. The browser sends the file in encrypted chunks straight to SharePoint.
5. The portal confirms with Microsoft that the file arrived in the right folder with the
   expected size, then records it and notifies Aleida. Files that fail these checks are removed.

Photos are re-encoded in the browser before upload, which strips hidden metadata such as GPS
location from phone pictures.

**Forms** (for example the Dependent Card and the Check Register) use the same path. The client
types the answers in the browser, the browser turns them into one PDF and sends it to SharePoint
exactly as above. Social Security numbers and answers Aleida marks Protected are typed, checked
(entered twice) and masked in the browser only: they are never saved in a draft, sent to the
portal's server, stored in the database, written to logs or put in an email. Other answers are
saved as a draft so the client can finish later; the browser removes SSNs and protected answers
before saving and the server removes them again. Drafts are deleted when Aleida accepts the form.
A submitted form is locked until Aleida asks for a redo; the client then re-enters any SSNs.

## 4. Access control

- **Admin file browser:** Aleida (and DubLow) can browse the client folders and their files from
  the admin area. It is read-only, limited to the client folders area, and every download is
  recorded in the audit log. Downloads go straight from SharePoint to the admin's browser through
  Microsoft's own short-lived link; the portal never handles the file.

- **Approved users:** each client can have several people who may sign in for them (the
  owner, an office manager, a spouse). Aleida adds and removes them; the client's main contact
  can also add and remove people for their own client. Each person signs in with their own
  email and sees every request for that client. Uploads record who sent them. Public sign-up
  is disabled. Removing a person's last access deletes their sign-in account, which ends every
  session.
- **Businesses and access per account:** a client's businesses are separate accounts, each
  with its own SharePoint folder, requests and files. Access is given per account: the owner
  can be given their own documents and all their businesses, a spouse only the ones they share,
  a business partner only that business. A person has one sign-in for all the accounts they
  were given, and the database checks that every one of their access records uses that same
  sign-in. What a signed-in person can read is worked out in the database from those records
  (row level security), so a partner cannot read the owner's personal requests or any other
  account, even by calling the database directly; automated tests prove this.
- **View as (admins only):** an admin can see the portal exactly as one person sees it, to
  answer a question or check what they were asked for. It needs an admin sign-in, is read only
  (it cannot upload, submit forms or change people), shows a banner while it is on, does not
  show the person's unsent form answers, and every view is written to the audit log
  (`admin.viewed_as`, with IDs only).
- **Clients sign in with one of:** Google or Microsoft (their own account, so their provider's
  MFA applies; only a verified email that belongs to an approved user is accepted, and
  Microsoft work accounts must have a domain-verified email); a passkey (Face ID, fingerprint
  or a phone: phishing-resistant and multi-factor by itself); or a password (at least 12
  characters) plus a code from an authenticator app. A password alone never signs anyone in.
- **Emailed one-time codes** are only for first-time setup and recovery. A code alone opens
  the setup screen and nothing else: the database refuses that session's token (row level
  security only honors sessions the portal approved after a full sign-in), so it cannot read
  any client record, request or upload. Recovery for someone who already set up a passkey or
  authenticator requires that factor first; if it is lost, Aleida resets their sign-in.
- **Continue on your phone:** someone already fully signed in on a computer can show a QR code
  on a request to finish it on their phone. The code is signed, made for that person and that
  one request, works once and expires after 5 minutes; it travels in the link's fragment, so
  it is never sent to or logged by any server. The phone's session reaches that one request
  and its upload API only (other pages send it back there, other APIs refuse it, it cannot
  make codes of its own) and ends after 30 minutes at most. Making and using codes is rate
  limited and recorded in the audit log (`client.phone_handoff_created`, and `client.login`
  with method `phone_handoff`).
- **Data access:** each signed-in person can read only the records, requests and uploads of the
  accounts they were given. This is enforced in the database itself (row level security) and covered by
  automated tests that prove a person cannot read another client's data. Nobody can change a
  record directly.
- **Sessions** end after 30 minutes without activity or 12 hours in total, whichever comes first.
  The page also signs itself out after 30 idle minutes.
- **Admins** sign in with Microsoft (Aleida's Entra ID tenant). Access requires being on an
  explicit allowlist, and each allowed email is bound to one Microsoft account. Admin sessions
  end after 60 idle minutes or 12 hours.
- **Backup admin sign-in (off by default):** setting `ADMIN_EMAIL_LOGIN=true` lets allowlisted
  admins sign in with a one-time code emailed to their address, for use while Microsoft
  sign-in is unavailable. It is rate limited and audited (`method=email_code`), but it is a
  single factor, so it should be switched off in production once Microsoft sign-in (with MFA)
  is working.
- **SharePoint access** uses a dedicated app with the `Sites.Selected` permission, granted write
  access to one SharePoint site only. It cannot read or write any other site, mailbox or
  OneDrive. A verification script proves this.
- **Archiving** a client immediately blocks their sign-in and hides all of their requests.
  Archiving a business hides it from everyone; people keep their other accounts.

### Repeating requests

Aleida can set a document to be requested automatically every week, every 2 weeks, twice a
month or every month. The settings are office-only: clients cannot read or change them, even
straight from the database API. The requests are created by a daily job that answers only
Vercel Cron, which must present a long secret kept in Vercel's settings; any other caller is
refused. The job only creates requests and emails the client, exactly as Aleida would by hand;
it never touches files. It records each request it creates in the audit log, and its own log
holds counts only.

File names are kept short so that every file still opens from the office's OneDrive on Windows
(260 characters for the whole path). The portal still decides every name and folder itself;
when a path would run long, it shortens the person's or business's name in the file name and
logs only the length, never the name or the path.

### Notion and Lead Alchemist sync

Client contact details are kept in step with the firm's Notion CRM and Lead Alchemist through
DubLow's quail-hollow-sync service (docs/sync.md). Only name, email, phone, client type and
portal status are shared. Every call between the portal and the sync service is signed with a
shared secret and expires after 5 minutes. Outside changes can never change a client's sign-in
email or create a portal client, and every change received is recorded in the audit log.

## 5. Protection against common attacks

- Brute force: sign-in code requests and attempts are rate limited per email and per IP address.
  The sign-in screen gives the same response whether or not an email is registered.
- Web attacks: strict Content-Security-Policy with per-request nonces, HSTS, framing blocked
  (`X-Frame-Options: DENY`), no referrer leakage, camera allowed only on the portal itself,
  same-origin checks on every state-changing request, httpOnly session cookies. The policy
  allows `'wasm-unsafe-eval'` (compiling WebAssembly only, never JavaScript `eval`) for the
  document scanner's edge detector, which ships inside the portal's own code; no outside
  scripts are loaded. Photos are processed on the client's phone and never leave it except
  as the final upload.
- Input validation on every server input (Zod schemas). Filenames and folder names are cleaned
  of unsafe characters and cannot escape the client's folder.
- Dependencies are pinned to exact versions, and none were installed if published in the
  previous 14 days (guards against freshly compromised packages).

## 6. Logging and monitoring

- The audit log records every sign-in (success and failure), code request, upload start,
  completion and rejection, email sent, and admin action, with the actor, the record ID, the
  time, IP address and browser type. It cannot be edited or deleted through the application.
- Application logs contain only event names and record IDs. They never contain file contents,
  sign-in codes, upload links, tokens, SSNs or email addresses.
- Aleida can review the audit log at `/admin/audit`.

## 7. Service providers

| Provider                              | Role                            | Customer information they hold                         |
| ------------------------------------- | ------------------------------- | ------------------------------------------------------ |
| Microsoft 365 (Quail Hollow's tenant) | Document storage, admin sign-in | Uploaded documents                                     |
| Supabase                              | Database and client sign-in     | Client profile, request and upload metadata, audit log |
| Vercel                                | Hosting                         | Transient request processing only; no file contents    |
| Resend                                | Transactional email             | Client name and email in notification emails           |
| Notion                                | Firm CRM                        | Client name, email, phone, client type, portal status  |
| HighLevel (Lead Alchemist)            | Firm CRM and marketing          | Client name, email, phone                              |
| quail-hollow-sync (DubLow, on Vercel) | Sync between portal and CRMs    | Passes the fields above through; stores none of them   |
| DubLow Digital                        | Developer and IT provider       | Admin access for support, on the allowlist             |

Quail Hollow should keep each provider's security documentation (SOC 2 reports, DPAs) with the
WISP and review them annually.

## 8. Items for the Qualified Individual to decide or review

1. **MFA for staff:** require MFA for Aleida and DubLow on the admin sign-in app with an Entra
   Conditional Access policy (or Security Defaults). Recommended before go-live.
2. **Client sign-in strength:** every full client sign-in is multi-factor or delegated to the
   client's own Google or Microsoft account (passkey; password plus authenticator app; or
   Google / Microsoft). First-time setup relies on the invited email address, like any invite.
   Confirm this meets the WISP's MFA requirement (16 CFR 314.4(c)(5)) for client access, and
   whether to require clients who use Google or Microsoft to have MFA turned on there.
3. **Retention:** how long upload metadata and audit logs are kept (open decision). Documents in
   SharePoint follow Quail Hollow's existing retention policy.
4. **Social Security cards:** whether to collect them as images or replace them later with a
   secure typed field.
5. **Access reviews:** review the admin allowlist and the Entra app assignments at least
   quarterly, and rotate the app secrets (or move to certificates) before expiry.
6. **CRM sharing:** client contact details now also live in Notion and Lead Alchemist. Confirm
   both are listed as service providers in the WISP, and that Lead Alchemist workflows do not
   send marketing to portal clients (they are tagged `client portal`).
7. **Incident response:** add the portal to the WISP's incident response plan. To cut off access
   quickly: archive the client (blocks everyone approved for it), remove or reset one person on
   the client's People card, remove an admin from `ADMIN_ALLOWLIST`, or
   disable the "Quail Hollow Client Portal" app in Entra (stops all uploads). Removing
   `SYNC_HUB_SECRET` from the portal turns the Notion and Lead Alchemist sync off.

## 9. Testing performed

- 129 automated unit tests (filename rules, folder rules, file type checks, session limits,
  signed cookies, CSP, upload chunking and retry, PDF assembly, upload verification, email
  escaping, log and audit redaction).
- 34 database tests proving row level security against a real Postgres database.
- 28 browser tests on phone-sized screens (security headers, CSP, route protection, CSRF
  checks, sign-in form).
- Lighthouse mobile: performance 99, accessibility 100 on the sign-in pages.
- A full end-to-end test on every change, against real Supabase sign-in and database security
  and a stand-in for SharePoint: emailed-code sign-in for staff and clients, photo, three-page
  scan and 40 MB uploads, isolation between clients (including direct database calls with a
  client's own login), accept, file browsing and the audit log, and a check that no upload links
  or sign-in codes are stored.
- Still to do with Microsoft: the first real upload to Quail Hollow's SharePoint once the Entra
  app is set up (milestone 10).
