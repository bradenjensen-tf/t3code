# Team Relay

Connect a T3 Code server to your organization's self-hosted Team Relay and manage who belongs to it. Team Relay is a Labs feature.

## Connect a server

1. Turn on **Settings → Labs → Team Relay** for the server.
2. Open **Settings → Team Relay**, enter your relay's `wss://` address and choose **Save**.
3. The server creates its own key the first time it talks to the relay. Until a relay Admin adds that key to your account, the status reads **Waiting for an admin**. Copy the key from the same page and send it to them.

Once the key is bound, the status shows who you are signed in as and your role. The key stays on the server; clients never see the private half. **Replace key** makes a new one, which an Admin has to bind again.

Turning the Labs switch off stops all Team Relay calls from that server. The key is kept, so turning it back on reconnects without another bind.

## Manage people

Relay Admins and Super Admins see a **People** section:

- **Add a person** by email and name with a role. They sign in with Google, or an Admin adds their key.
- **Change a role** or **Deactivate** someone. Deactivating revokes their keys right away; **Reactivate** restores the account, but their old keys stay revoked.
- Admins manage Members and guests. Only Super Admins can manage Admins or make someone an Admin.

The relay checks every change itself, so a control that's visible but not allowed for you returns the relay's reason.

Team Relay settings are on web and desktop. The mobile app doesn't show them yet.
