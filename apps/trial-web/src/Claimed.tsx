import { WORKER } from "./copy.ts";
import { EMAIL_GUIDE, Locally } from "./parts.tsx";
import { useState } from "react";
import { Heading, Line, Out } from "./ui.tsx";

/** Stands for the person's own value in the last command. */
const FIRST_VALUE = "YOUR-FIRST-VALUE";

/**
 * After the claim. The key that reads the codes is replaced first: replacing the sign-in secret signs everyone out, and the
 * next sign-in needs a code that only the person's own key can read.
 */
export function Claimed(props: { appUrl?: string | undefined; aiOff?: boolean | undefined; onRestart(): void }) {
  const { appUrl, aiOff, onRestart } = props;
  const [leaving, setLeaving] = useState(false);
  const address = appUrl ?? "https://YOUR-APP-ADDRESS";
  return (
    <>
      <Heading
        tab="Make it yours"
        lead="Our copies of your app's address, its codes key and the link to keep it are deleted. We made two secrets when we set the app up. Replace both, so that only you hold them."
      >
        Your app is yours. Now change its two secrets
      </Heading>
      <div className="columns">
        <div className="main">
          <section className="panel">
            <h2>In a terminal</h2>
            <p>
              You need <Out href="https://nodejs.org">Node.js</Out> 22.19 or later. On Windows, use Command Prompt: PowerShell may refuse these commands. Work
              in an empty folder, in this order.
            </p>
            <ol className="guide">
              <li>
                <h3>Sign in to Cloudflare</h3>
                <p>Use the account you claimed the app with. If a later command asks which account, pick the one that holds the app.</p>
                <Line text="npx wrangler login" what="the sign-in command" />
              </li>
              <li>
                <h3>Make two random values</h3>
                <p>Run this twice. Save the first value in a password manager: it opens your app's sign-in codes. You need the second one only once.</p>
                <Line text={'node -p "crypto.randomUUID()+crypto.randomUUID()"'} what="the command that makes a random value" />
              </li>
              <li>
                <h3>Replace the key that reads sign-in codes</h3>
                <p>Paste the first value when it asks. It shows only stars.</p>
                <Line text={`npx wrangler secret put POC_ACCESS_KEY --name ${WORKER}`} what="the command that replaces the codes key" />
              </li>
              <li>
                <h3>Replace the sign-in secret</h3>
                <p>
                  Paste the second value. This signs everyone out, you too. If you turned on two-factor sign-in in the app, turn it off before this step and on
                  again after it: the new secret makes your authenticator's codes stop working.
                </p>
                <Line text={`npx wrangler secret put BETTER_AUTH_SECRET --name ${WORKER}`} what="the command that replaces the sign-in secret" />
              </li>
              <li>
                <h3>Sign in again</h3>
                <p>Ask your app for a code, then read it with this command. Put your first value in place of {FIRST_VALUE}.</p>
                <Line text={`curl "${address}/api/message-outbox?limit=5" -H "x-poc-key: ${FIRST_VALUE}"`} what="the command that reads sign-in codes" />
              </li>
            </ol>
          </section>
          <section className="aside-section">
            <h2>No terminal?</h2>
            <p>
              In the Cloudflare dashboard, open Workers &amp; Pages, then {WORKER}, then Settings, then Variables and Secrets. Edit POC_ACCESS_KEY first, then
              BETTER_AUTH_SECRET. Give each its own long random value, such as one from a password manager, and deploy the change.
            </p>
          </section>
        </div>
        <aside>
          <section className="aside-section">
            <h2>Your app's address</h2>
            {appUrl ? (
              <>
                <Line text={appUrl} what="your app's address" />
                <p>
                  Save it now. This tab has the only copy we can show you. <Out href={appUrl}>Open the app</Out>
                </p>
              </>
            ) : (
              <p>This tab does not have it. In the Cloudflare dashboard, open Workers &amp; Pages, then {WORKER}.</p>
            )}
          </section>
          <section className="aside-section">
            <h2>Still switched off</h2>
            <ul className="plain">
              <li>
                Email. Set it up before you invite anyone. This app has no project folder on your computer, so of the two ways in the{" "}
                <Out href={EMAIL_GUIDE}>email guide</Out> only ZeptoMail fits. Set its four values with <code>npx wrangler secret put</code> and add{" "}
                <code>--name {WORKER}</code> each time.
              </li>
              {aiOff && <li>AI replies. Cloudflare did not allow them when we set this app up.</li>}
              <li>Scheduled jobs. The trial left them out. They come back when you deploy an app from your own project.</li>
            </ul>
          </section>
          <Locally title="Change how it works" tried />
          <div className="actions">
            {leaving && <p id="leaving">This tab then forgets this app's address and these steps.</p>}
            <button
              type="button"
              className="button"
              aria-describedby={leaving ? "leaving" : undefined}
              onClick={() => (leaving ? onRestart() : setLeaving(true))}
            >
              {leaving ? "Yes, start another trial" : "Start another trial"}
            </button>
          </div>
        </aside>
      </div>
    </>
  );
}
