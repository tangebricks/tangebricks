# @tangebricks/marketplace-splits

Splits each sale between the platform and a vendor, holds the vendor's part for a number of days, and records payouts.
The brick is experimental: a payout is recorded as paid, but no payment provider sends the money, so each one is sent by hand.

## Who can do what

| Permission | Route | By default |
| --- | --- | --- |
| `contracts.manage` | `POST /marketplace/contracts` | owner, admin |
| `contracts.read` | `GET /marketplace/contracts/:vendorId` | owner, admin |
| `splits.record` | `POST /marketplace/splits` | owner, admin |
| `balances.read` | `GET /marketplace/balances/:vendorId` | owner, admin |
| `payouts.request` | `POST /marketplace/payouts` | owner, admin |
| `payouts.read` | `GET /marketplace/payouts` | owner, admin |

With rbac-policy, give another role a permission with the resource `marketplace-splits/<name>` and its action, for example
`marketplace-splits/balances` with `read`. A read permission covers every vendor of the workspace. Without it the answer is
403, the same for a vendor that exists and one that does not. An API key follows its own role.

## A seller sees their own numbers

A `vendorId` is a text your app chooses. The brick does not know which person it is, so it has no route for "my own balance".
Your app knows, and adds the route itself. Take the vendor from your own table by the signed-in person, never from the request:

```ts
import { MarketplaceSplitsService } from "@tangebricks/marketplace-splits";

// Behind the workspace guard, which sets `ctx`. `sellers` is your table: one row per seller, written by an admin.
app.get("/api/my-sales", async (c) => {
  const { workspaceId, userId } = c.get("ctx");
  const seller = await c.env.DB.prepare("SELECT vendor_id FROM sellers WHERE workspace_id = ? AND user_id = ?")
    .bind(workspaceId, userId)
    .first<{ vendor_id: string }>();
  if (!seller?.vendor_id) return c.json({ error: "You are not a seller here" }, 404);
  const splits = new MarketplaceSplitsService(c.env.DB);
  return c.json({
    balance: await splits.getVendorBalance(workspaceId, seller.vendor_id, "usd"),
    payouts: await splits.listPayouts(workspaceId, seller.vendor_id),
  });
});
```
