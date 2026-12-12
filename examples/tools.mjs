// Example tools for Query() and Mutation(), used with:
//   openui-notion --mock --replay examples/team-dashboard.oui --tools examples/tools.mjs
// Each export is an async function that takes the call's arguments and returns data.
const tickets = [
  { id: 1, title: "Login fails on Safari", team: "web", status: "open", priority: "high" },
  { id: 2, title: "Slow page load", team: "web", status: "open", priority: "medium" },
  { id: 3, title: "Crash on upload", team: "mobile", status: "open", priority: "high" },
  { id: 4, title: "Typo in settings", team: "mobile", status: "closed", priority: "low" },
  { id: 5, title: "Dark mode colors", team: "web", status: "closed", priority: "low" },
];

export async function list_tickets({ team = "all", status = "open" } = {}) {
  const rows = tickets.filter((t) => (team === "all" || t.team === team) && (status === "all" || t.status === status));
  return { rows, count: rows.length };
}

export async function close_ticket({ id }) {
  const t = tickets.find((x) => x.id === Number(id));
  if (!t) throw new Error(`No ticket ${id}`);
  t.status = "closed";
  return { ok: true, id: t.id };
}
