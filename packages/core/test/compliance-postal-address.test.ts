import { describe, expect, test } from "vitest";
import { lintComplianceCopy } from "../src/pacing/compliance.ts";

function lintCommercialEmail(body: string) {
  return lintComplianceCopy({
    channel: "email",
    transport: "gmail_local",
    subject: "NYC venue partnership with The Network",
    text: `Hello! Sent by The Network's AI Partnerships Coordinator. Reply or unsubscribe anytime.\n${body}`,
    isCommercial: true,
    isAiGenerated: true,
  });
}

describe("lintComplianceCopy postal address matching", () => {
  test("accepts multi-word US streets, bare Broadway, standard suffixes, and Post Office Box", () => {
    for (const address of [
      "Eliza Research Corp, 123 West 42nd Street, New York, NY 10036",
      "The Network Ops, 40 W 25th St, New York, NY 10010",
      "The Network Ops, 350 E. 23rd St., New York, NY 10010",
      "The Network Ops, 450 North Main Street, Austin, TX 78701",
      "The Network Ops, 200 S Park Ave, Winter Park, FL 32789",
      "The Network Ops, 100 Martin Luther King Jr. Blvd, Oakland, CA 94607",
      "The Network Ops, 123 St. Marks Place, New York, NY 10009",
      "The Network Ops, 42-15 Crescent St, Long Island City, NY 11101",
      "The Network Ops, 123 A Street, Washington, DC 20002",
      "The Network Ops, 555 Broadway, New York, NY 10012",
      "The Network Ops, 555 West Broadway, New York, NY 10012",
      "The Network Ops, 100 Corporate Parkway, Miami, FL 33131",
      "The Network Ops, 1200 Harbor Court, San Francisco, CA 94105",
      "The Network Ops, 450 Park Terrace, Austin, TX 78704",
      "The Network Ops, 100 Union Square, New York, NY 10003",
      "The Network Ops, 200 Dupont Circle, Washington, DC 20036",
      "The Network Ops, Post Office Box 42, Austin, TX 78701",
      "The Network Ops, 100 Martin Luther King Junior Memorial Blvd, Oakland, CA 94607",
      "The Network Ops, 1 Infinite Loop, Cupertino, CA 95014",
      "The Network Ops, 555 Broadway",
      "The Network Ops\n555 Broadway\nNew York, NY 10012",
      "The Network Ops, 555 Broadway Suite 400, New York, NY 10012",
      "The Network Ops, 555 Broadway #400, New York, NY 10012",
      "The Network Ops, 555 Broadway New York, NY 10012",
      "The Network Ops, 401 Broadway E, Seattle, WA 98102",
      "The Network Ops | 555 Broadway | New York, NY 10012",
    ]) {
      const result = lintCommercialEmail(address);
      expect(result.ok, address).toBe(true);
      expect(result.violations, address).toEqual([]);
    }
  });

  test("rejects prose, clock times, prices, phone numbers, and line-broken fragments without a postal address", () => {
    for (const text of [
      "Join us at 7 pm on Main St for coffee.",
      "Meet at 7 p.m. Main St lobby.",
      "Doors open at 7:30 Main St lobby.",
      "Meet at 5 pm near the street.",
      "2026 event updates on the road.",
      "10 reasons to visit our place tonight.",
      "Win a $200 gift card on the way.",
      "Win $500 Broadway tickets this Friday.",
      "Win 200 Broadway tickets this Friday.",
      "200 Broadway seats available.",
      "Order 5 Broadway shows.",
      "The 2026 Broadway season opens in May.",
      "We know 12 Broadway-style venues.",
      "Budget $1,200 Main St catering quote.",
      "Call 555-0199 Main St desk for info.",
      "Call 123-456-7890 Main St desk for info.",
      "Meet on 42nd Street near the park.",
      "Join us at 5\nMain Street tonight.",
    ]) {
      const result = lintCommercialEmail(text);
      expect(result.ok, text).toBe(false);
      expect(result.violations, text).toContain("missing_postal_address");
    }
  });
});
