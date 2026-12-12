import type { UseNavigateResult } from "@tanstack/react-router";
import type { SidebarTarget } from "./sidebar-items.ts";

// Goes where a sidebar item links, from code (a page's button that leads to another page, like the Inbox's "Connect
// your coding agent"). One case per route so each call stays typed (AD-1); a new target is a type error here until it
// gets its case, so no target is ever a silent no-op.

export function navigateToTarget(navigate: UseNavigateResult<string>, target: SidebarTarget): void {
  switch (target.to) {
    case "/p/$project/overview":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/bricks":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/bricks/$brickId":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/data":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/data/$table":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/workflows":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/workflows/$workflowId":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/history":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/history/$revision":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/inbox":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/inbox/$itemId":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/deploys":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/monitor":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/agents":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/settings":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/p/$project/connections":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    case "/o/$org/connected":
      void navigate({ to: target.to, params: target.params, search: target.search });
      return;
    default: {
      const unhandled: never = target;
      throw new Error(`No route for the sidebar target ${JSON.stringify(unhandled)}`);
    }
  }
}
