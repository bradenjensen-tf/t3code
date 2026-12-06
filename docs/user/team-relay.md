# Team Relay

Connect a T3 Code server to your organization's self-hosted Team Relay to chat with your team, share threads with them, and manage who belongs to it. Team Relay is a Labs feature.

## Connect a server

1. Turn on **Settings → Labs → Team Relay** for the server.
2. Open **Settings → Team Relay**, enter your relay's `wss://` address and choose **Save**.
3. The server creates its own key the first time it talks to the relay. Until the key is bound to your account, the status reads **Waiting for an admin**. Bind it one of two ways:
   - **Sign in with Google**, if your relay accepts Google sign-in. Enter the relay's OAuth web client ID under **Google client ID** first. The page's address (for example `https://app.t3.codes`) must be an authorized JavaScript origin on that client.
   - Copy the key from the same page and send it to a relay Admin, who adds it to your account.

Once the key is bound, the status shows who you are signed in as and your role. The key stays on the server; clients never see the private half. **Replace key** makes a new one, which an Admin has to bind again.

Turning the Labs switch off stops all Team Relay calls from that server. The key is kept, so turning it back on reconnects without another bind.

## Chat

Once the server is connected, **Team Relay** appears in the sidebar and in the command palette (**Open Team Relay**). You can also bind a key to it under **Settings → Keybindings**.

- **Channels**: create one, join a public channel, or leave. You can edit and delete your own messages.
- **Direct messages**: pick someone under **Message someone**. Standard DMs are readable by your organization, so retention and legal holds cover them. The conversation says so.
- **Confidential messages** are end-to-end encrypted, so only you and the other person can read them. The option appears only when an Admin has given you confidential mode. Files can't be attached to them.
- **Files** up to 8 MB can be attached in channels and standard DMs. They're stored on the relay.

The relay decides what you may do. Guests, for example, can only message the people their org allows. When the relay refuses something, the conversation shows its reason.

## Share a thread

Choose **Share on Team Relay** from a thread's menu or the command palette. Share with a person, a user group or a channel at one of four levels:

- **View**: read the thread as it runs.
- **Comment**: also post in the shared thread.
- **Prompt**: also send prompts to the agent and stop a run.
- **Full**: also answer approvals. They act as you in that thread, so give it sparingly.

Your org caps the level each role can receive. Change a level or **Revoke** a share from the same dialog at any time. People you share with find the thread under **Shared threads** in Team Relay. Your server checks each person's level on every action it receives, so a refused action is reported back in the thread.

Shared threads are stored on the relay, so your org's retention and legal holds cover them. You pick from the people, groups and channels you may share with: guests only if they share a channel with you, and channels only ones you can see.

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

**Full-access thread shares** lists every thread someone shared at Full, with its owner and who shared it.

## Compliance

Compliance Officers see a **Compliance** section. Every call made there is recorded in the relay's audit log.

1. **Start a compliance session** by signing in with Google again. A session lasts an hour, or until you choose **End session**.
2. **Legal holds**: place a hold for a case, with custodians, channels, a text query and dates. Pick custodians and channels from the relay's directory, which includes deactivated people and archived channels. A hold is never edited. Each change, including **Release**, adds a version you can see under **History**. Held messages can't be deleted, even by retention.
3. **Search and export**: filter by custodians, channels, dates, event kinds and text. Results include deleted and edited versions, up to 500. **Export** builds a signed bundle for a case. Keep its manifest hash, so the files can be checked offline later with the relay's `verify-export` command. Exports are off on a relay until your organization turns them on. Large cases are exported with the relay's own command instead.

**Retention** shows how long messages are kept. By default everything is kept forever. Super Admins can set a policy for the org, a kind of channel or one channel, and the most specific one wins.

## Where it works

Team Relay chat, sharing and settings are on web and desktop. The mobile app doesn't support Team Relay.

Google sign-in, both binding the key and starting a compliance session, runs in a browser. In the desktop app, open the same server in T3 Code on the web (see [Remote access](./remote-access.md)) and sign in there. The key and the session belong to the server, so they apply to the desktop app as well.
