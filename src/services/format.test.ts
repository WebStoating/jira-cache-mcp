import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatRelatedTicket,
  formatTicketDetails,
  formatTicketHeader,
  formatTimestamp,
} from "./format.ts";
import type { Ticket } from "./jira.ts";

describe("ticket formatting", () => {
  const ticket: Ticket = {
    key: "A-1",
    type: "",
    status: "",
    summary: "Title",
    description: "Long description",
    labels: ["web"],
    comments: [{ author: "Alice", body: "A comment", created: "" }],
    assignee: "",
    created: "",
    updated: "",
    related: [],
  };

  test("formats the last modified date in the given time zone", () => {
    const iso = "2026-12-10T14:23:45.123Z";
    assert.equal(formatTimestamp(iso, "UTC"), "2026-12-10 14:23 UTC");
    assert.equal(formatTimestamp(iso, "Europe/Berlin"), "2026-12-10 15:23 GMT+1");
    assert.equal(formatTimestamp(iso, "America/New_York"), "2026-12-10 09:23 EST");
    assert.equal(
      formatTimestamp("2026-12-31T23:30:00.000Z", "Asia/Tokyo"),
      "2027-01-01 08:30 GMT+9",
    );
    assert.equal(formatTimestamp(""), "(unknown)");
  });

  test("shows the assignee, dates and related tickets, and nothing else", () => {
    const details = formatTicketDetails(
      {
        ...ticket,
        assignee: "Bob",
        created: "2026-12-01T09:00:00.000Z",
        updated: "2026-12-10T14:23:45.123Z",
      },
      "UTC",
    );
    assert.equal(
      details,
      "Assignee: Bob\nCreated: 2026-12-01 09:00 UTC\nLast modified: 2026-12-10 14:23 UTC\n\nRelated tickets: (none)",
    );
  });

  test("marks related tickets found by AI", () => {
    assert.equal(
      formatRelatedTicket({
        key: "B-2",
        type: "Relates",
        direction: "outbound",
        relation: "relates to",
        source: "ai",
      }),
      "- B-2 · Relates · outbound (relates to) · found by AI",
    );
  });

  test("formats a related ticket without a relation phrase", () => {
    assert.equal(
      formatRelatedTicket({
        key: "B-2",
        type: "",
        direction: "inbound",
        relation: "",
        source: "jira",
      }),
      "- B-2 · - · inbound",
    );
  });

  test("shows '-' for a missing type or status", () => {
    assert.equal(formatTicketHeader(ticket), "A-1 · - · - · Title");
  });

  test("adds the related ticket's status and summary when they are known", () => {
    const related = {
      key: "PROJ-7",
      type: "Blocks",
      direction: "outbound" as const,
      relation: "blocks",
    };
    assert.equal(
      formatRelatedTicket({ ...related, status: "Open", summary: "Fix API" }),
      "- PROJ-7 · Blocks · outbound (blocks) · Open · Fix API",
    );
    assert.equal(
      formatRelatedTicket({ ...related, status: "", summary: "Fix API" }),
      "- PROJ-7 · Blocks · outbound (blocks) · - · Fix API",
    );
    assert.equal(
      formatRelatedTicket({ ...related, status: null, summary: null }),
      "- PROJ-7 · Blocks · outbound (blocks)",
    );
  });
});
