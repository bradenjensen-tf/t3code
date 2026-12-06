# Team Relay

Connect a T3 Code server to your organization's self-hosted Team Relay and manage who belongs to it. Team Relay is a Labs feature.

## Connect a server

1. Turn on **Settings → Labs → Team Relay** for the server.
2. Open **Settings → Team Relay**, enter your relay's `wss://` address and choose **Save**.
3. The server creates its own key the first time it talks to the relay. Until the key is bound to your account, the status reads **Waiting for an admin**. Bind it one of two ways:
   - **Sign in with Google**, if your relay accepts Google sign-in. Enter the relay's OAuth web client ID under **Google client ID** first. The page's address (for example `https://app.t3.codes`) must be an authorized JavaScript origin on that client.
   - Copy the key from the same page and send it to a relay Admin, who adds it to your account.

Once the key is bound, the status shows who you are signed in as and your role. The key stays on the server; clients never see the private half. **Replace key** makes a new one, which an Admin has to bind again.

Turning the Labs switch off stops all Team Relay calls from that server. The key is kept, so turning it back on reconnects without another bind.

## Manage people

Relay Admins and Super Admins see a **People** section:

- **Add a person** by email and name with a role. They sign in with Google, or an Admin adds their key.
- **Change a role** or **Deactivate** someone. Deactivating revokes their keys right away; **Reactivate** restores the account, but their old keys stay revoked.
- Admins manage Members and guests. Only Super Admins can manage Admins or make someone an Admin.

Members whose org has invites set to "by request" see **Request an invite** instead. An Admin approves or declines it under **Invite requests**.

The relay checks every change itself, so a control that's visible but not allowed for you returns the relay's reason.

## Org admin

Admins see the org settings; only Super Admins can change them. Admins also manage:

- **Invite requests** from Members: approve or decline.
- **User groups** and their members.
- **Confidential mode** grants, to a person or to a group for all its members. Grants only take effect while a Super Admin has confidential mode turned on for the org.

Super Admins also choose **Compliance Officers**. Being an Admin doesn't make someone a Compliance Officer.

## Compliance

Compliance Officers see a **Compliance** section. Every call made there is recorded in the relay's audit log.

1. **Start a compliance session** by signing in with Google again. A session lasts an hour, or until you choose **End session**. Replacing the server's key ends it.
2. **Legal holds**: place a hold for a case, with custodians, channels, a text query and dates. A hold is never edited. Each change, including **Release**, adds a version you can see under **History**. Held messages can't be deleted, even by retention.
3. **Search and export**: filter by custodians, channels, dates, event kinds and text. Results include deleted and edited versions, up to 500. **Export** builds a signed bundle for a case. Keep its manifest hash, so the files can be checked offline later with the relay's `verify-export` command. Exports are off on a relay until your organization turns them on. Large cases are exported with the relay's own command instead.

**Retention** shows how long messages are kept. By default everything is kept forever. Super Admins can set a policy for the org, a kind of channel or one channel, and the most specific one wins.

## Where it works

Team Relay settings are on web and desktop. The mobile app doesn't show them yet.

Google sign-in, both binding the key and starting a compliance session, runs in a browser. In the desktop app, open the same server in T3 Code on the web (see [Remote access](./remote-access.md)) and sign in there. The key and the session belong to the server, so they apply to the desktop app as well.
