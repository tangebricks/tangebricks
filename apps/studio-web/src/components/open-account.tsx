import { useRouter } from "@tanstack/react-router";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { Button } from "../ui/button.tsx";

/** Story 16.8: from a page that stands in place of Studio to the person's own account, which is open to them all the same. */
export function OpenAccount() {
  const router = useRouter();
  return (
    <Button type="button" variant="ghost" data-testid="open-account" onClick={() => void router.navigate({ to: "/account" })}>
      {ACCOUNT_COPY.openAccount}
    </Button>
  );
}
