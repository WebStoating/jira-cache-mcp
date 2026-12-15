import type { RelatedTicket, RelatedTicketSource, Ticket } from "./jira.ts";

/**
 * A related ticket as printed: from Jira and AI during `sync` (with
 * `source`), or from the graph during `query` (with the related ticket's
 * `status` and `summary`; `null` when it was never synced).
 */
export type DisplayRelatedTicket = Pick<
  RelatedTicket,
  "key" | "type" | "direction" | "relation"
> & {
  readonly source?: RelatedTicketSource;
  readonly status?: string | null;
  readonly summary?: string | null;
};

/** The ticket fields the formatters print. */
export interface DisplayTicket extends Pick<
  Ticket,
  "key" | "type" | "status" | "summary" | "assignee" | "created" | "updated"
> {
  readonly related: readonly DisplayRelatedTicket[];
}

/** Header line: Ticket ID · Issue Type · Status · Summary. */
export function formatTicketHeader(ticket: DisplayTicket): string {
  return [ticket.key, ticket.type || "-", ticket.status || "-", ticket.summary].join(" · ");
}

/**
 * One related ticket: ID · link type · direction (relation from this
 * ticket's side), marked "found by AI" when AI found it in the text, then
 * the related ticket's status and summary when they are known.
 */
export function formatRelatedTicket(related: DisplayRelatedTicket): string {
  const relation = related.relation ? ` (${related.relation})` : "";
  const source = related.source === "ai" ? " · found by AI" : "";
  const known = related.status != null && related.summary != null;
  const details = known ? ` · ${related.status || "-"} · ${related.summary}` : "";
  return `- ${related.key} · ${related.type || "-"} · ${related.direction}${relation}${source}${details}`;
}

/**
 * Formats an ISO timestamp as `YYYY-MM-DD HH:mm <zone>` in the given time
 * zone (default: the user's local one), for example `2026-12-10 15:23 GMT+1`.
 */
export function formatTimestamp(iso: string, timeZone?: string): string {
  if (!iso) return "(unknown)";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

/** Details below the header: assignee, created and last modified dates, and related tickets. */
export function formatTicketDetails(ticket: DisplayTicket, timeZone?: string): string {
  return [
    [
      `Assignee: ${ticket.assignee || "(unassigned)"}`,
      `Created: ${formatTimestamp(ticket.created, timeZone)}`,
      `Last modified: ${formatTimestamp(ticket.updated, timeZone)}`,
    ].join("\n"),
    ticket.related.length > 0
      ? `Related tickets:\n${ticket.related.map(formatRelatedTicket).join("\n")}`
      : "Related tickets: (none)",
  ].join("\n\n");
}
