import { T } from "gt-react";
import { useEffect, useRef, useState } from "react";

const GIS_SCRIPT = "https://accounts.google.com/gsi/client";

interface GoogleIdentityServices {
  readonly accounts: {
    readonly id: {
      initialize(config: {
        client_id: string;
        nonce: string;
        callback: (response: { credential?: string }) => void;
        auto_select?: boolean;
        cancel_on_tap_outside?: boolean;
      }): void;
      renderButton(parent: HTMLElement, options: Record<string, string | number>): void;
    };
  };
}

declare global {
  interface Window {
    google?: GoogleIdentityServices;
  }
}

let gisLoading: Promise<GoogleIdentityServices> | null = null;

function loadGoogleIdentityServices(): Promise<GoogleIdentityServices> {
  if (window.google) return Promise.resolve(window.google);
  gisLoading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = GIS_SCRIPT;
    script.async = true;
    script.onload = () => (window.google ? resolve(window.google) : reject(new Error("no GIS")));
    script.onerror = () => {
      gisLoading = null;
      reject(new Error("Google sign-in could not load"));
    };
    document.head.append(script);
  });
  return gisLoading;
}

/**
 * Google Identity Services only runs on an http(s) page whose origin is listed on the OAuth
 * client. The desktop app's own scheme can't be, so desktop signs in from a browser instead.
 */
export const googleSignInSupported = () => /^https?:$/.test(window.location.protocol);

/**
 * Google's own sign-in button. The ID token it returns names `nonce`, so the relay can tell
 * which key it may bind or which key's session it opens; the token goes to this server, which
 * forwards it signed with its key.
 */
export function GoogleSignInButton({
  clientId,
  nonce,
  onToken,
}: {
  readonly clientId: string;
  readonly nonce: string;
  readonly onToken: (idToken: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Google's script renders the button into a DOM node we own.
  useEffect(() => {
    let cancelled = false;
    loadGoogleIdentityServices().then(
      (google) => {
        if (cancelled || !container.current) return;
        google.accounts.id.initialize({
          client_id: clientId,
          nonce,
          auto_select: false,
          cancel_on_tap_outside: true,
          callback: (response) => {
            if (response.credential) onToken(response.credential);
          },
        });
        google.accounts.id.renderButton(container.current, {
          type: "standard",
          theme: "outline",
          size: "medium",
          text: "signin_with",
        });
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [clientId, nonce, onToken]);

  if (failed)
    return (
      <p className="text-destructive text-xs">
        <T>Google sign-in could not load.</T>
      </p>
    );
  return <div ref={container} />;
}
