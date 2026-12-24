// Retell -> Memberful bridge
//  - /lookup-member: read-only lookup for Riya (Retell custom function)
//  - /hubspot/duplicate-cleanup: team-only cleanup of duplicate Memberful
//    accounts, plus "Find by name" to locate a member's other accounts
//    accounts, triggered from a HubSpot ticket property (Riya can't reach it)
//  - /send-link-text: Riya texts the caller a fixed link via a Zapier -> SlickText Zap
//  - One-time backlog cleanup: reply in each stuck AI-handoff ticket's email
//    thread, then close it (POST /admin/backlog-reply)
//  - Chargeback auto-cancel (every 15 min): turns off auto-renew for members who open
//    a chargeback (dry run unless DISPUTE_CANCEL_MODE=live)
//  - Daily dispute alert (9 AM Puerto Rico): posts Stripe disputes that need a
//    response soon as a phone/computer push notification and/or email
//  - Auto-merge duplicate tickets: a new ticket from someone who already has an
//    open ticket is merged into it and keeps that owner (plus an hourly sweep)
//  - LaunchPass members (hourly, from Stripe) are included in the HubSpot billing
//    sync, ticket billing summaries, the HDN Membership object and Riya's lookup
//  - Billing actions on tickets: cancel auto-renew, extend access, refund (refund
//    needs the "Refund approved by Asia" box), each Preview then Confirm
//  - Discord usernames (hourly): fills the HubSpot "Discord Username" contact property
//    from each member's linked Discord ID, so agents can find members by username
//  - Discord role auto fix (every 20 min): adds missing plan roles for active
//    members (and Unlocked roles once configured); dry run unless ROLE_FIX_MODE=live
//  - Trial sync (hourly): copies Memberful trial end dates to HubSpot contacts
//    so a HubSpot workflow can send a reminder before the trial converts
// Deploy on Railway. Env vars:
//   RETELL_API_KEY, MEMBERFUL_API_KEY,
//   HUBSPOT_TOKEN, HUBSPOT_CLIENT_SECRET,
//   ZAPIER_SMS_HOOK_URL, ZAPIER_SMS_TOKEN,
//   ADMIN_TOKEN (optional, lets you trigger the trial sync / dispute alert on demand),
//   STRIPE_DISPUTES_KEY (restricted key, Disputes: Read),
//   STRIPE_READ_KEY (restricted key, Subscriptions/Customers/Invoices/Products: Read) for LaunchPass members,
//   STRIPE_WRITE_KEY (restricted key: Subscriptions Write, Charges and Refunds Write, Customers Read) for ticket billing actions,
//   ALERT_NTFY_TOPIC (phone/computer push) and/or ALERT_EMAIL_HOOK (Zapier hook -> Gmail)
// npm i express retell-sdk

import crypto from "node:crypto";
import express from "express";
import pg from "pg";
import Retell from "retell-sdk";

// retell-sdk v6 verify() needs the Web Crypto API on globalThis (missing on Node 18)
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

const app = express();
// Raw body so Retell signature verification is exact
app.use(express.raw({ type: "application/json" }));

const MEMBERFUL_URL = "https://aristotlesignals.memberful.com/api/graphql";

// Verify the request actually came from Retell
async function verifyRetell(req, res, next) {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : "";
  // verify is async in retell-sdk v6, so it must be awaited
  const ok = await Retell.verify(
    raw,
    process.env.RETELL_API_KEY, // the key with the webhook badge
    req.headers["x-retell-signature"]
  );
  if (!ok) return res.status(401).json({ error: "unauthorized" });
  try {
    req.body = JSON.parse(raw);
  } catch {
    return res.status(400).json({ error: "bad json" });
  }
  next();
}

async function memberful(query, variables, attempt = 0) {
  const r = await fetch(MEMBERFUL_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.MEMBERFUL_API_KEY}`,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0",
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    // Memberful sometimes answers with an HTML error page (rate limit / hiccup): wait and retry
    if (attempt < 4) {
      await new Promise((res) => setTimeout(res, (attempt + 1) * 15000));
      return memberful(query, variables, attempt + 1);
    }
    throw new Error(`Memberful returned ${r.status} non-JSON after ${attempt + 1} tries: ${text.slice(0, 80)}`);
  }
}

// Confirm field names in Memberful's API Explorer before going live
const SUB_FIELDS = "id active autorenew pastDue createdAt activatedAt expiresAt trialStartAt trialEndAt plan { name priceCents intervalUnit intervalCount }";

const LOOKUP = `
  query ($email: String!) {
    memberByEmail(email: $email) {
      id
      fullName
      discordUserId
      subscriptions { ${SUB_FIELDS} }
    }
  }`;

// ---- Subscription details, shared by Riya's lookup, name search and cleanup notes ----
function usd(cents) {
  if (cents == null) return null;
  return "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
}
function planPrice(plan) {
  if (!plan || plan.priceCents == null) return null;
  if (plan.priceCents === 0) return "free";
  const unit = (plan.intervalUnit || "").toLowerCase();
  const n = plan.intervalCount || 1;
  if (!unit) return usd(plan.priceCents);
  return n === 1 ? `${usd(plan.priceCents)}/${unit}` : `${usd(plan.priceCents)} every ${n} ${unit}s`;
}
function longDate(t) {
  return t
    ? new Date(t * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/Puerto_Rico" })
    : null;
}
// Plain-English status for one subscription
function subDetails(s) {
  const now = Date.now() / 1000;
  const onTrial = s.active && s.trialEndAt && s.trialEndAt > now;
  let status;
  if (!s.active) status = s.expiresAt ? `ended ${longDate(s.expiresAt)}` : "ended";
  else if (s.pastDue) status = `ACTIVE but PAST DUE (payment failed)${s.expiresAt ? `, access through ${longDate(s.expiresAt)}` : ""}`;
  else if (onTrial) status = s.autorenew ? `FREE TRIAL, converts to paid on ${longDate(s.trialEndAt)}` : `FREE TRIAL, canceled, access ends ${longDate(s.trialEndAt)}`;
  else if (!s.autorenew) status = `ACTIVE, canceled (won't renew), access ends ${longDate(s.expiresAt)}`;
  else status = s.expiresAt ? `ACTIVE, renews ${longDate(s.expiresAt)}` : "ACTIVE, no end date";
  return {
    plan: s.plan?.name || "unknown plan",
    price: planPrice(s.plan),
    active: !!s.active,
    status,
    auto_renew: !!s.autorenew,
    past_due: !!s.pastDue,
    on_trial: !!onTrial,
    trial_ends_on: onTrial ? longDate(s.trialEndAt) : null,
    started_on: longDate(s.createdAt),
    renews_or_ends_on: longDate(onTrial ? s.trialEndAt : s.expiresAt),
  };
}
function subLine(s) {
  const d = subDetails(s);
  return `${d.plan}${d.price ? ` (${d.price})` : ""}: ${d.status}; started ${d.started_on || "?"}`;
}
function sortSubs(subs) {
  return [...(subs || [])].sort((a, b) => (b.active - a.active) || ((b.createdAt || 0) - (a.createdAt || 0)));
}

// ---- Discord: is the member's linked Discord account in the server, and with which roles ----
// Uses a bot that's already in the HDN server (read-only). Env: DISCORD_BOT_TOKEN, DISCORD_GUILD_ID,
// optional DISCORD_PAID_ROLE_IDS (comma-separated role IDs that paid members should have).
let discordRoles = { at: 0, byId: new Map() };
async function discordApi(path) {
  const r = await fetch(`https://discord.com/api/v10${path}`, {
    headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` },
  });
  if (r.status === 429) {
    const wait = Number((await r.json().catch(() => ({}))).retry_after || 1);
    await new Promise((res) => setTimeout(res, Math.min(wait, 5) * 1000));
    return discordApi(path);
  }
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function roleNames(ids) {
  if (Date.now() - discordRoles.at > 60 * 60 * 1000) {
    const { status, body } = await discordApi(`/guilds/${process.env.DISCORD_GUILD_ID}/roles`);
    if (status === 200 && Array.isArray(body)) discordRoles = { at: Date.now(), byId: new Map(body.map((r) => [r.id, r.name])) };
  }
  return ids.map((id) => discordRoles.byId.get(id) || id);
}
// ---- Discord usernames for HubSpot (so agents can find a member by Discord username) ----
// Memberful only stores the Discord user ID. Each hourly run maps IDs to current usernames:
// first by paging the server's member list (needs the bot's "Server Members" intent);
// if that's not allowed, by looking up members one at a time (capped per run, cached).
const discordNames = { byId: new Map(), checkedAt: new Map(), mode: null, lastRun: null, lastCount: 0, error: null };
const DISCORD_NAME_RECHECK_MS = 24 * 60 * 60 * 1000;
const DISCORD_NAME_LOOKUPS_PER_RUN = 1500;

async function refreshDiscordNamesFromServerList() {
  const gid = process.env.DISCORD_GUILD_ID;
  let after = "0", pages = 0, count = 0;
  const seen = new Map();
  while (pages < 500) {
    const { status, body } = await discordApi(`/guilds/${gid}/members?limit=1000&after=${after}`);
    if (status !== 200 || !Array.isArray(body)) return { ok: false, status };
    pages++;
    for (const mem of body) {
      if (mem.user?.id && mem.user.username) { seen.set(mem.user.id, mem.user.username); count++; }
    }
    if (body.length < 1000) break;
    after = body[body.length - 1].user.id;
  }
  const now = Date.now();
  for (const [id, name] of seen) { discordNames.byId.set(id, name); discordNames.checkedAt.set(id, now); }
  // Who is in the server right now (for the HubSpot "HDN Discord in server" field)
  if (seen.size > 1000) { discordNames.inServer = new Set(seen.keys()); discordNames.inServerAt = now; }
  return { ok: true, count };
}

async function refreshDiscordNamesOneByOne(ids) {
  const gid = process.env.DISCORD_GUILD_ID;
  const now = Date.now();
  const due = ids.filter((id) => now - (discordNames.checkedAt.get(id) || 0) > DISCORD_NAME_RECHECK_MS)
    .slice(0, DISCORD_NAME_LOOKUPS_PER_RUN);
  let found = 0;
  const stopAt = Date.now() + 50 * 60 * 1000; // finish well before the next hourly run
  for (const id of due) {
    if (Date.now() > stopAt) break;
    try {
      let { status, body } = await discordApi(`/guilds/${gid}/members/${id}`);
      let name = status === 200 ? body?.user?.username : null;
      if (status === 404) {
        // Not in the server any more: still get their username from their Discord profile
        const u = await discordApi(`/users/${id}`);
        if (u.status === 200) name = u.body?.username || null;
      }
      if (status === 200 || status === 404) discordNames.checkedAt.set(id, Date.now());
      if (name) { discordNames.byId.set(id, name); found++; }
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  return { checked: due.length, found };
}

async function refreshDiscordNames() {
  if (!process.env.DISCORD_BOT_TOKEN || !process.env.DISCORD_GUILD_ID) return;
  // Only members the billing sync writes to HubSpot (active, or ended within 120 days)
  const cutoff = Date.now() / 1000 - 120 * 86400;
  const ids = [...new Set([...allBillingMembers()].filter((m) => {
    const sub = primarySub(m);
    return m.discordUserId && sub && (sub.active || (sub.expiresAt && sub.expiresAt > cutoff));
  }).map((m) => String(m.discordUserId)))];
  try {
    let result;
    if (discordNames.mode !== "one_by_one") {
      result = await refreshDiscordNamesFromServerList();
      if (result.ok) discordNames.mode = "server_list";
      else { console.log(`Discord member list not allowed (${result.status}); looking members up one by one`); discordNames.mode = "one_by_one"; }
    }
    if (discordNames.mode === "one_by_one") result = await refreshDiscordNamesOneByOne(ids);
    else {
      // Linked accounts that left the server: fill those from their Discord profile
      const missing = ids.filter((id) => !discordNames.byId.has(id));
      await refreshDiscordNamesOneByOne(missing);
    }
    discordNames.lastRun = new Date().toISOString();
    discordNames.lastCount = ids.filter((id) => discordNames.byId.has(id)).length;
    discordNames.error = null;
    console.log(`Discord usernames: ${discordNames.lastCount} of ${ids.length} linked members known (${discordNames.mode})`);
  } catch (e) {
    discordNames.error = String(e.message || e).slice(0, 300);
    console.error("Discord username refresh failed:", discordNames.error);
  }
}

// Which Discord role(s) each Memberful plan should give (matched by role NAME, so role IDs don't matter)
function expectedRolesForPlan(planName, sub) {
  // Roles Memberful actually gives each plan (checked against the server, Dec 2026). Any one of
  // the listed roles counts as "has the role"; the first is the one the auto fix would add.
  // "7-Day Trial" plans keep their name after the member converts, so with a subscription we go
  // by its trial end date: in trial -> the (T) role, converted -> the paid role.
  const n = (planName || "").toLowerCase();
  const yearly = /year|\(y\)/.test(n);
  const nowS = Date.now() / 1000;
  const trial = sub ? !!(sub.trialEndAt && sub.trialEndAt > nowS) : /trial/.test(n);
  if (/mentee|mentorship/.test(n)) return /all access/.test(n) ? ["Mentee + All Access (Y)", "All Access (Y)"] : ["Mentee + Live (Y)", "Mentees"];
  if (/all access/.test(n)) {
    if (/instant alerts|sms/.test(n)) return ["All Access + Instant Alerts", "All Access", "All Access (Y)"];
    return yearly ? ["All Access (Y)", "All Access", "All Access + Instant Alerts"] : ["All Access", "All Access + Instant Alerts", "All Access (Y)"];
  }
  if (/real estate/.test(n)) return ["Real Estate + Options"];
  if (/university/.test(n)) return ["Honey Drip University"];
  if (/sports/.test(n)) return /option/.test(n) ? ["Sports + Options"] : ["Sports Bettors", "Sports (T)"];
  if (/live trading/.test(n)) {
    if (/add-?on/.test(n)) return ["Add On", "Live Trading (Y)"];
    return yearly ? ["Live Trading (Y)"] : trial ? ["Live Trading (T)"] : ["Live Trading"];
  }
  // Options trials: the older "7-Day Trial" plan gives Options (T); the current "7-Day Free Trial" gives Free Trial
  if (/option/.test(n)) return yearly ? ["Options (Y)"] : trial ? ["Options (T)", "Free Trial"] : ["PREMIUM_MEMBERS"];
  if (/free trial/.test(n)) return trial ? ["Free Trial"] : ["PREMIUM_MEMBERS"];
  return [];
}

async function discordStatus(discordUserId, activePlans = []) {
  // activePlans: subscription objects (preferred, so trials vs converted are told apart) or plan names
  const activePlanNames = activePlans.map((p) => (typeof p === "string" ? p : p?.plan?.name));
  if (!process.env.DISCORD_BOT_TOKEN || !process.env.DISCORD_GUILD_ID) return { checked: false };
  if (!discordUserId) return { checked: true, linked: false, summary: "No Discord account linked in Memberful" };
  try {
    const { status, body } = await discordApi(`/guilds/${process.env.DISCORD_GUILD_ID}/members/${discordUserId}`);
    if (status === 404) {
      return { checked: true, linked: true, in_server: false, summary: "Discord linked, but NOT in the server" };
    }
    if (status !== 200) return { checked: false, error: `Discord ${status}` };
    const roles = await roleNames(body.roles || []);
    const paidIds = (process.env.DISCORD_PAID_ROLE_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
    const hasPaid = paidIds.length ? (body.roles || []).some((r) => paidIds.includes(r)) : null;
    const name = body.user?.global_name || body.user?.username || "";
    const lower = roles.map((r) => String(r).toLowerCase());
    // For each active plan, does the member have the role that plan should give?
    const planChecks = activePlans.map((p) => {
      const plan = typeof p === "string" ? p : p?.plan?.name;
      const expected = expectedRolesForPlan(plan, typeof p === "string" ? undefined : p);
      const ok = !expected.length || expected.some((e) => lower.includes(e.toLowerCase()));
      return { plan, expected_role: expected.join(" or ") || null, has_role: ok };
    });
    const missing = planChecks.filter((c) => !c.has_role);
    let summary = `In the server as ${name || "unknown"}${body.user?.username ? ` (@${body.user.username})` : ""}; roles: ${roles.length ? roles.join(", ") : "none"}`;
    if (missing.length) summary += ` (MISSING role for their plan: ${missing.map((m) => `${m.plan} should have "${m.expected_role}"`).join("; ")})`;
    else if (activePlanNames.length && planChecks.length) summary += " (roles match their plan)";
    else if (hasPaid === false) summary += " (MISSING paid role)";
    return {
      checked: true, linked: true, in_server: true,
      username: body.user?.username || null, display_name: name || null,
      roles, has_paid_role: hasPaid, plan_role_checks: planChecks, roles_match_plan: !missing.length,
      joined_server_on: body.joined_at ? longDate(Math.floor(new Date(body.joined_at).getTime() / 1000)) : null,
      summary,
    };
  } catch (e) {
    return { checked: false, error: String(e.message || e) };
  }
}

// Retell custom function: lookup_member  (args: { email })
app.post("/lookup-member", verifyRetell, async (req, res) => {
  const email = (req.body?.args?.email || "").trim().toLowerCase();
  if (!email) return res.json({ result: "No email provided." });

  try {
    const { data, errors } = await memberful(LOOKUP, { email });
    if (errors) console.error(errors);
    const lp = externalMember(email);
    const m = data?.memberByEmail ? withLaunchPass({ ...data.memberByEmail, email }) : lp || null;
    if (!m) {
      return res.json({
        result: "No member found with that email. Ask if they used a different email.",
      });
    }

    const subs = sortSubs(m.subscriptions);
    const active = subs.filter((s) => s.active);

    // Only what the agent needs to say out loud. Plan prices are public; no card details.
    res.json({
      result: {
        found: true,
        name: m.fullName,
        has_active_plan: active.length > 0,
        active_subscription_count: active.length, // >1 can explain double billing
        active_plans: active.map(subDetails),
        any_past_due: active.some((s) => s.pastDue),
        // Last few ended plans, so Riya can explain an expired trial or lapsed plan
        past_plans: subs.filter((s) => !s.active).slice(0, 3).map(subDetails),
        // Where they pay: Memberful, LaunchPass, or both (LaunchPass plans also say "[LaunchPass]")
        pays_through: paysThrough(m),
        // Discord: linked? in the server? which roles?
        discord: !m.discordUserId && (m.source === "LaunchPass" || m.source === "Whop")
          ? { checked: true, linked: false, summary: `Joined through ${m.source}, but no Discord account found in ${m.source}'s records yet` }
          : await discordStatus(m.discordUserId, active.filter((x) => !isExternalSub(x))),
      },
    });
  } catch (e) {
    console.error(e);
    res.json({ result: "Lookup is unavailable right now. Take their details and escalate." });
  }
});


// ---------------------------------------------------------------------------
// Riya texts a link (Retell custom function: send_link_text, args: { link_type })
// Guardrails: only texts the number that is calling (from Retell's call data,
// never from anything Riya says), fixed link types only, one text per call.
// ---------------------------------------------------------------------------

const MEMBERFUL_SIGN_IN = "https://aristotlesignals.memberful.com/auth/sign_in";
const DISCORD_RECONNECT = "https://aristotlesignals.memberful.com/account/discord/authorize";
const SUPPORT_FORM = "https://share.hsforms.com/2MgOAUJOaRI6W1PRppczVkwuaf69";
const STOP = "Reply STOP to opt out.";

// Message text for each link type (the Zap sends whatever "message" the bridge provides)
const LINK_TEXTS = {
  account_sign_in: `Honey Drip Network: Here's your account link to update your card, upgrade, or cancel: ${MEMBERFUL_SIGN_IN} ${STOP}`,
  discord_reconnect: `Honey Drip Network: Tap to reconnect Discord to your plan (make sure you're logged into the right Discord first): ${DISCORD_RECONNECT} ${STOP}`,
  support_ticket: `Honey Drip Network: Submit a support ticket here: ${SUPPORT_FORM} ${STOP}`,
  apparel_store: `Honey Drip Apparel: Shop Drop 001 here: https://www.honeydripnetwork.com/category/all-products ${STOP}`,
  affiliate_signup: `Honey Drip Network: Join the affiliate program (50% recurring commission): https://whop.com/checkout/14YkAEgaxs8lrBICDD-XgcQ-eRh2-Jvy9-Zdxdfy0T1m8v/ ${STOP}`,
  all_links: `Honey Drip Network links. Account: ${MEMBERFUL_SIGN_IN} Discord: ${DISCORD_RECONNECT} Support: ${SUPPORT_FORM} ${STOP}`,
};
const LINK_TYPES = Object.keys(LINK_TEXTS);

// Plans Riya can sell by phone (Memberful plan IDs, confirmed via the Memberful API)
const CHECKOUT_PLANS = {
  // Riya recommends these
  options_monthly:      { id: "48773",  name: "Options Trading (Monthly)",        price: "$125/month" },
  live_trading_monthly: { id: "81750",  name: "Options + Live Trading (Monthly)", price: "$200/month" },
  free_trial:           { id: "147065", name: "Options Trading 7-Day Free Trial", price: "free for 7 days, then $125/month (first-time members only)" },
  // Only when the caller asks for one of these specifically
  options_yearly:       { id: "56175",  name: "Options Trading (Yearly)",         price: "$1,100/year" },
  live_trading_yearly:  { id: "84062",  name: "Options + Live Trading (Yearly)",  price: "$2,000/year" },
  all_access_monthly:   { id: "81709",  name: "All Access (Monthly)",             price: "$250/month" },
  all_access_yearly:    { id: "89735",  name: "All Access (Yearly)",              price: "$2,600/year" },
  real_estate_options:  { id: "122687", name: "Real Estate + Options (Monthly)",  price: "$165/month" },
  honey_drip_university:{ id: "91193",  name: "Honey Drip University (Monthly)",  price: "$25/month" },
};
function checkoutUrl(planId) {
  return `https://aristotlesignals.memberful.com/checkout?plan=${planId}&utm_source=phone&utm_medium=riya`;
}

const textedCalls = new Map(); // `${call_id}:${kind}` -> time sent

function toTenDigit(e164) {
  const digits = (e164 || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  if (digits.length === 10) return digits;
  return "";
}

// Shared: text the caller (only the number that's calling), max one text of each kind per call
async function textCaller(req, res, kind, linkType, message, okResult) {
  const call = req.body?.call || {};
  const phone = call.direction === "outbound" ? call.to_number : call.from_number;
  const tenDigit = toTenDigit(phone);
  if (!tenDigit) {
    return res.json({ result: "Can't text this caller (no US phone number on the call). Offer to email the link instead, or point them to honeydripnetwork.com." });
  }
  const callId = call.call_id || "";
  const key = `${callId}:${kind}`;
  if (callId && textedCalls.has(key)) {
    return res.json({ result: `A ${kind === "checkout" ? "checkout link" : "link"} was already texted on this call. Don't send another; ask them to check their messages.` });
  }
  try {
    const r = await fetch(process.env.ZAPIER_SMS_HOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: process.env.ZAPIER_SMS_TOKEN, link_type: linkType, message, phone_e164: phone, phone_10: tenDigit, call_id: callId }),
    });
    if (!r.ok) throw new Error(`Zapier hook ${r.status}`);
    if (callId) textedCalls.set(key, Date.now());
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, t] of textedCalls) if (t < dayAgo) textedCalls.delete(id);
    res.json({ result: okResult });
  } catch (e) {
    console.error(`text (${kind}) failed:`, e);
    res.json({ result: "The text didn't go through. Offer to email the link instead, or point them to honeydripnetwork.com." });
  }
}

// Retell custom function: send_link_text (args: { link_type })
app.post("/send-link-text", verifyRetell, async (req, res) => {
  const linkType = String(req.body?.args?.link_type || "").toLowerCase();
  if (!LINK_TYPES.includes(linkType)) {
    return res.json({ result: "Unknown link type. Offer to email the link instead." });
  }
  return textCaller(req, res, "link", linkType, LINK_TEXTS[linkType],
    "Text sent to the caller's phone. Tell them it should arrive in a moment.");
});

// Retell custom function: send_checkout_link (args: { plan })
// Riya never takes card details by phone; the caller pays on Memberful's secure checkout page.
app.post("/send-checkout-link", verifyRetell, async (req, res) => {
  const planKey = String(req.body?.args?.plan || "").toLowerCase();
  const plan = CHECKOUT_PLANS[planKey];
  if (!plan) return res.json({ result: "Unknown plan. Confirm which plan they want and try again." });
  const message =
    `Honey Drip Network: Here's your secure checkout link for ${plan.name} (${plan.price}): ${checkoutUrl(plan.id)} ` +
    `Renews automatically, cancel anytime. ${STOP}`;
  return textCaller(req, res, "checkout", `checkout_${planKey}`, message,
    `Checkout link for ${plan.name} (${plan.price}) texted. Tell them it should arrive in a moment and they can complete checkout while you stay on the line. After they finish, ask for the email they used and call lookup_member to confirm the plan is active.`);
});

// ---------------------------------------------------------------------------
// Duplicate account cleanup (team-only, triggered from HubSpot)
//
// A teammate fills in "Old Memberful emails" on a ticket, then sets
// "Duplicate cleanup" to Preview or Delete. HubSpot sends a webhook here.
// Guardrails: never deletes an account with an active subscription, never
// deletes the ticket contact's own email, max 5 emails per run.
// ---------------------------------------------------------------------------

const HUBSPOT = "https://api.hubapi.com";
const MAX_EMAILS = 5;

// Confirmed in Memberful's API Explorer: memberDelete(id: ID!) -> MemberDeletePayload { id }
const DELETE_MEMBER =
  process.env.MEMBERFUL_DELETE_MUTATION ||
  `mutation ($id: ID!) { memberDelete(id: $id) { id } }`;

// Verify HubSpot's v3 webhook signature
function verifyHubSpot(req) {
  const sig = req.headers["x-hubspot-signature-v3"];
  const ts = Number(req.headers["x-hubspot-request-timestamp"]);
  if (!sig || !ts) return false;
  if (Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false; // older than 5 min
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : "";
  const uri = `https://${req.headers.host}${req.originalUrl}`;
  const expected = crypto
    .createHmac("sha256", process.env.HUBSPOT_CLIENT_SECRET)
    .update(`POST${uri}${raw}${ts}`)
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function hubspot(method, path, body) {
  const r = await fetch(`${HUBSPOT}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HubSpot ${method} ${path} -> ${r.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function addNote(ticketId, contactId, html) {
  const associations = [
    { to: { id: ticketId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 228 }] },
  ];
  if (contactId) {
    associations.push({
      to: { id: contactId },
      types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }],
    });
  }
  await hubspot("POST", "/crm/v3/objects/notes", {
    properties: { hs_timestamp: new Date().toISOString(), hs_note_body: html },
    associations,
  });
}

async function runCleanup(ticketId, mode) {
  const ticket = await hubspot(
    "GET",
    `/crm/v3/objects/tickets/${ticketId}?properties=old_memberful_emails&associations=contacts`
  );
  const contactId = ticket.associations?.contacts?.results?.[0]?.id || null;

  // The ticket contact's email is treated as the ACTIVE account and is never deleted
  let activeEmail = "";
  if (contactId) {
    const c = await hubspot("GET", `/crm/v3/objects/contacts/${contactId}?properties=email`);
    activeEmail = (c.properties?.email || "").trim().toLowerCase();
  }

  const emails = [
    ...new Set(
      (ticket.properties?.old_memberful_emails || "")
        .split(/[\s,;]+/)
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes("@"))
    ),
  ];

  const lines = [];
  if (!emails.length) lines.push("No emails found in Old Memberful emails.");
  if (!contactId) lines.push("Ticket has no associated contact, so the active email can't be protected. Nothing was deleted.");
  if (emails.length > MAX_EMAILS) lines.push(`Only the first ${MAX_EMAILS} emails were processed.`);

  if (contactId) {
    for (const email of emails.slice(0, MAX_EMAILS)) {
      if (email === activeEmail) {
        lines.push(`${email}: SKIPPED, this is the member's active email.`);
        continue;
      }
      const { data, errors } = await memberful(LOOKUP, { email });
      if (errors) {
        lines.push(`${email}: ERROR looking up (${errors[0]?.message}).`);
        continue;
      }
      const m = data?.memberByEmail;
      if (!m) {
        lines.push(`${email}: no Memberful account found.`);
        continue;
      }
      const active = (m.subscriptions || []).filter((s) => s.active);
      if (active.length) {
        lines.push(
          `${email}: SKIPPED, has an active subscription (${active.map(subLine).join("; ")}). Handle this one by hand.`
        );
        continue;
      }
      if (mode !== "delete") {
        const hist = sortSubs(m.subscriptions).slice(0, 3).map(subLine).join("; ") || "no subscriptions";
        const dc = await discordStatus(m.discordUserId);
        lines.push(`${email}: would DELETE member #${m.id} (${m.fullName || "no name"}), no active subscriptions. History: ${hist}.${dc.summary ? ` Discord: ${dc.summary}.` : ""}`);
        continue;
      }
      const del = await memberful(DELETE_MEMBER, { id: m.id });
      if (del.errors) {
        lines.push(`${email}: DELETE FAILED (${del.errors[0]?.message}).`);
      } else if (!del.data?.memberDelete?.id) {
        lines.push(`${email}: DELETE NOT CONFIRMED, Memberful didn't return the deleted id. Check this account by hand.`);
      } else {
        lines.push(`${email}: DELETED member #${m.id} (${m.fullName || "no name"}).`);
      }
    }
  }

  const title = mode === "delete" ? "Duplicate cleanup: DELETE run" : "Duplicate cleanup: preview (nothing deleted)";
  const footer =
    mode === "delete"
      ? "Next: have the member reconnect Discord, then add back the time they missed."
      : 'If this looks right, set "Duplicate cleanup" to Delete.';
  await addNote(
    ticketId,
    contactId,
    `<b>${title}</b><br>Active email (protected): ${activeEmail || "none"}<br><br>${lines.join("<br>")}<br><br>${footer}`
  );

  // Reset the trigger so the button can be used again
  await hubspot("PATCH", `/crm/v3/objects/tickets/${ticketId}`, {
    properties: { duplicate_cleanup: "" },
  });
}


// ---------------------------------------------------------------------------
// Memberful name search (for finding duplicate accounts)
// Memberful's API can only look members up by email, so the bridge keeps an
// in-memory list of every member (id, name, email, subscriptions) and searches
// it by name. New members are picked up every hour; a full rebuild runs nightly
// so renamed or deleted accounts drop out. Read-only on Memberful.
// ---------------------------------------------------------------------------

const memberIndex = { byId: new Map(), cursor: null, ready: false, building: false, builtAt: 0 };

const MEMBERS_PAGE = `
  query ($after: String) {
    members(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node { id fullName email phoneNumber discordUserId orders { createdAt totalCents status } subscriptions { ${SUB_FIELDS} } } }
    }
  }`;

async function refreshMemberIndex({ full = false } = {}) {
  if (memberIndex.building) return;
  memberIndex.building = true;
  const started = Date.now();
  try {
    const byId = full ? new Map() : memberIndex.byId;
    let after = full ? null : memberIndex.cursor;
    let pages = 0;
    for (;;) {
      const { data, errors } = await memberful(MEMBERS_PAGE, { after });
      if (errors) throw new Error(`Memberful: ${errors[0]?.message}`);
      const conn = data?.members;
      for (const e of conn?.edges || []) byId.set(e.node.id, e.node);
      pages++;
      if (conn?.pageInfo?.endCursor) after = conn.pageInfo.endCursor;
      if (!conn?.pageInfo?.hasNextPage) break;
      await new Promise((r) => setTimeout(r, 150)); // be gentle with Memberful
    }
    memberIndex.byId = byId;
    memberIndex.cursor = after;
    memberIndex.ready = true;
    memberIndex.builtAt = Date.now();
    console.log(`Member index ${full ? "rebuilt" : "updated"}: ${byId.size} members, ${pages} pages, ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    console.error("Member index refresh failed:", e);
  } finally {
    memberIndex.building = false;
  }
}

// ---------------------------------------------------------------------------
// LaunchPass members (read-only, from Stripe)
// LaunchPass has no API, but every LaunchPass checkout is a normal Stripe
// subscription tagged with metadata.launchpassVersion. Hourly, the bridge loads
// those subscriptions and turns each into the same shape as a Memberful member,
// so the billing sync, ticket summaries, the HDN Membership object and Riya's
// lookup all cover LaunchPass members too. Plans show as "... [LaunchPass]".
// If someone has both, their LaunchPass subscriptions are merged into their
// Memberful record (matched by email).
// Env: STRIPE_READ_KEY (restricted key: Subscriptions, Customers, Invoices,
//      Products all Read), optional LAUNCHPASS_SINCE (default 2026-11-01).
// ---------------------------------------------------------------------------

// HDN's Stripe account defaults to API version 2020-03-02, which has no customer search.
// Pin a newer version for the bridge's own calls (period end is still on the subscription in this version).
const STRIPE_API_VERSION = "2024-06-20";
const LAUNCHPASS_APP = "ca_8gbjnNKiaolAbfuGRz23VAoInys4FyG8"; // LaunchPass's Stripe Connect app
const lpIndex = { byEmail: new Map(), ready: false, builtAt: 0, building: false, error: null };
const stripeProductNames = new Map();

async function stripeGet(path, key = process.env.STRIPE_READ_KEY) {
  const r = await fetch(`https://api.stripe.com/v1${path}`, {
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_API_VERSION },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Stripe ${r.status}: ${body?.error?.message}`);
  return body;
}

async function stripeProductName(id) {
  if (!id) return "LaunchPass plan";
  if (!stripeProductNames.has(id)) {
    try { stripeProductNames.set(id, (await stripeGet(`/products/${id}`)).name || "LaunchPass plan"); }
    catch { return "LaunchPass plan"; }
  }
  return stripeProductNames.get(id);
}

function isLaunchPassSub(s) {
  return s.application === LAUNCHPASS_APP || !!(s.metadata?.launchpassVersion || s.metadata?.launchPassVersion);
}

// One Stripe subscription -> the same fields the Memberful code reads (SUB_FIELDS)
async function lpToSub(s) {
  const item = s.items?.data?.[0];
  const price = item?.price || s.plan || {};
  const live = ["trialing", "active", "past_due", "unpaid", "incomplete"].includes(s.status);
  const periodEnd = item?.current_period_end || s.current_period_end || null;
  return {
    source: "LaunchPass",
    stripeSubscriptionId: s.id,
    canceledAt: s.cancel_at_period_end || s.cancel_at ? s.canceled_at || null : null,
    active: live,
    autorenew: live && !s.cancel_at_period_end && !s.cancel_at,
    pastDue: ["past_due", "unpaid", "incomplete"].includes(s.status),
    createdAt: s.created,
    activatedAt: s.start_date || s.created,
    expiresAt: live ? s.cancel_at || periodEnd : s.ended_at || s.canceled_at || periodEnd,
    trialStartAt: s.trial_start || null,
    trialEndAt: s.trial_end || null,
    plan: {
      name: `${await stripeProductName(typeof price.product === "string" ? price.product : price.product?.id)} [LaunchPass]`,
      priceCents: price.unit_amount ?? price.amount ?? null,
      intervalUnit: price.recurring?.interval || price.interval || null,
      intervalCount: price.recurring?.interval_count || price.interval_count || 1,
    },
  };
}

async function refreshLaunchPassIndex() {
  await refreshLaunchPassDiscord();
  if (!process.env.STRIPE_READ_KEY) { lpIndex.error = "STRIPE_READ_KEY not set"; return; }
  if (lpIndex.building) return;
  lpIndex.building = true;
  const started = Date.now();
  try {
    const since = Math.floor(new Date(process.env.LAUNCHPASS_SINCE || "2026-11-01T00:00:00Z").getTime() / 1000);
    const byEmail = new Map();
    let startingAfter = null, seen = 0;
    for (let page = 0; page < 100; page++) {
      const qs = new URLSearchParams({ status: "all", limit: "100", "created[gte]": String(since) });
      qs.append("expand[]", "data.customer");
      qs.append("expand[]", "data.latest_invoice");
      if (startingAfter) qs.set("starting_after", startingAfter);
      const body = await stripeGet(`/subscriptions?${qs}`);
      for (const s of body.data || []) {
        seen++;
        if (!isLaunchPassSub(s)) continue;
        const c = typeof s.customer === "object" ? s.customer : null;
        const email = (c?.email || "").trim().toLowerCase();
        if (!email || c?.deleted) continue;
        const m = byEmail.get(email) || {
          id: `lp:${c.id}`,
          source: "LaunchPass",
          fullName: c.name || "",
          email,
          phoneNumber: c.phone || null,
          discordUserId: lpDiscord.byEmail.get(email)?.discordId || null,
          stripeCustomerId: c.id,
          affiliate: c.metadata?.Affiliate || null,
          orders: [],
          subscriptions: [],
        };
        m.subscriptions.push(await lpToSub(s));
        const inv = typeof s.latest_invoice === "object" ? s.latest_invoice : null;
        if (inv && inv.status === "paid" && (inv.amount_paid || 0) > 0) {
          m.orders.push({ createdAt: inv.status_transitions?.paid_at || inv.created, totalCents: inv.amount_paid, status: "completed" });
        }
        byEmail.set(email, m);
      }
      if (!body.has_more || !body.data?.length) break;
      startingAfter = body.data[body.data.length - 1].id;
    }
    lpIndex.byEmail = byEmail;
    lpIndex.ready = true;
    lpIndex.builtAt = Date.now();
    lpIndex.error = null;
    console.log(`LaunchPass index: ${byEmail.size} members from ${seen} Stripe subscriptions, ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    lpIndex.error = String(e.message || e);
    console.error("LaunchPass index refresh failed:", lpIndex.error);
  } finally {
    lpIndex.building = false;
  }
}

// ---------------------------------------------------------------------------
// LaunchPass: which Discord account each LaunchPass member uses
// LaunchPass's Stripe data has no Discord info, but its bot logs every activation
// and cancellation in the private #launchpass channel, e.g.
//   **<@123...>** (name@mail.com) agreed to the #terms-and-conditions activating ...
//   name@mail.com (123...) subscription has been **cancelled** and they've been **kicked**
// Hourly the bridge reads that channel (with DISCORD_BOT_TOKEN = HD Mod, which has
// View Channel + Read Message History there) and maps email -> Discord ID.
// Env: LAUNCHPASS_LOG_CHANNEL_ID (default: the HDN #launchpass channel).
// ---------------------------------------------------------------------------
const lpDiscord = { byEmail: new Map(), messages: 0, lastRun: null, error: null };
async function refreshLaunchPassDiscord() {
  if (!process.env.DISCORD_BOT_TOKEN) return;
  const channel = process.env.LAUNCHPASS_LOG_CHANNEL_ID || "1570166394992074813";
  try {
    const all = [];
    let before = null;
    for (let page = 0; page < 100; page++) {
      const { status, body } = await discordApi(`/channels/${channel}/messages?limit=100${before ? `&before=${before}` : ""}`);
      if (status !== 200 || !Array.isArray(body)) throw new Error(`Discord ${status} reading #launchpass${status === 403 || status === 404 ? " (the bot needs View Channel + Read Message History there)" : ""}`);
      all.push(...body);
      if (body.length < 100) break;
      before = body[body.length - 1].id;
    }
    const byEmail = new Map();
    let withText = 0;
    // Oldest first, so the latest Discord account for an email wins
    for (const msg of all.reverse()) {
      if (msg.author?.id !== "487051324052078623" && msg.author?.username !== "LaunchPass") continue;
      const text = String(msg.content || "");
      if (text) withText++;
      const email = (text.match(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0];
      const id = (text.match(/<@!?(\d{15,21})>/) || text.match(/\((\d{15,21})\)/) || [])[1];
      if (!email || !id) continue;
      const cancelled = /cancel|kicked|expired|ended/i.test(text) && !/agreed|activat/i.test(text);
      byEmail.set(email.toLowerCase(), { discordId: id, active: !cancelled, at: msg.timestamp });
    }
    if (all.length && !withText) throw new Error("#launchpass messages came back empty: the bot needs the Message Content intent");
    lpDiscord.byEmail = byEmail;
    lpDiscord.messages = all.length;
    lpDiscord.lastRun = new Date().toISOString();
    lpDiscord.error = null;
    console.log(`LaunchPass Discord log: ${byEmail.size} members with a Discord account (from ${all.length} #launchpass messages)`);
  } catch (e) {
    lpDiscord.error = String(e.message || e).slice(0, 300);
    console.error("LaunchPass Discord log read failed:", lpDiscord.error);
  }
}

// ---------------------------------------------------------------------------
// Whop members (read-only). Whop's API gives each membership's email and the
// Discord account the member linked, so Whop members get the same HubSpot fields,
// Discord username, lookups and role-fix protection as Memberful/LaunchPass ones.
// Env: WHOP_API_KEY (Whop dashboard -> Developer -> API keys). Off without it.
// Plans show as "... [Whop]".
// ---------------------------------------------------------------------------
const whopIndex = { byEmail: new Map(), ready: false, builtAt: 0, building: false, error: null, count: 0, api: null };
async function whopFetch(url) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.WHOP_API_KEY}`, Accept: "application/json" } });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (!r.ok) { const e = new Error(`Whop ${r.status}: ${String(body?.error?.message || body?.message || text).slice(0, 200)}`); e.status = r.status; throw e; }
  return body;
}
function whopTime(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v > 1e12 ? Math.floor(v / 1000) : v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}
function whopMoneyCents(m) {
  if (m == null) return null;
  if (typeof m === "number") return Math.round(m * 100);
  // Whop Money objects give the amount in dollars (e.g. 125 or "125.00"); "decimals" is display precision
  if (typeof m === "object" && m.amount != null) return Math.round(Number(m.amount) * 100);
  return null;
}
// Current API (v1, what new account keys use): members give the email, memberships give
// status and the linked Discord account (external_accounts). Joined on user id.
async function loadWhopV1() {
  const acct = process.env.WHOP_ACCOUNT_ID || "biz_3FYkIYGlbalZBn";
  const base = "https://api.whop.com/api/v1";
  const users = new Map(); // user_id -> { email, name }
  let after = null;
  for (let page = 0; page < 500; page++) {
    const body = await whopFetch(`${base}/members?account_id=${acct}&first=100${after ? `&after=${encodeURIComponent(after)}` : ""}`);
    for (const mb of body?.data || []) {
      const uid = mb.user?.id;
      if (uid) users.set(uid, { email: String(mb.email || "").trim().toLowerCase(), name: mb.name || mb.user?.name || mb.display_name || mb.user?.username || "" });
    }
    if (!body?.page_info?.has_next_page) break;
    after = body.page_info.end_cursor;
  }
  const out = [];
  after = null;
  for (let page = 0; page < 500; page++) {
    const body = await whopFetch(`${base}/memberships?account_id=${acct}&first=100${after ? `&after=${encodeURIComponent(after)}` : ""}`);
    for (const ms of body?.data || []) {
      const u = users.get(ms.user_id) || {};
      const discord = (ms.external_accounts || []).find((a) => a.platform === "discord");
      const status = String(ms.status || "").toLowerCase();
      out.push({
        id: ms.id, userId: ms.user_id, email: u.email, name: u.name, status,
        active: ["active", "trialing", "past_due"].includes(status),
        discordId: discord?.external_id ? String(discord.external_id) : null, discordUsername: discord?.username || null,
        product: ms.product?.title || null, priceCents: whopMoneyCents(ms.renewal_price),
        cancelAtPeriodEnd: !!ms.cancel_at_period_end, canceledAt: whopTime(ms.canceled_at),
        createdAt: whopTime(ms.created_at), periodEnd: whopTime(ms.current_period_end || ms.expires_at),
      });
    }
    if (!body?.page_info?.has_next_page) break;
    after = body.page_info.end_cursor;
  }
  return { list: out, users: users.size };
}
// Older API (v2): memberships carry email and discord directly
async function loadWhopV2() {
  const out = [];
  for (let page = 1; page <= 400; page++) {
    const body = await whopFetch(`https://api.whop.com/api/v2/memberships?page=${page}&per=50&expand[]=product`);
    const list = body?.data || [];
    for (const ms of list) {
      const status = String(ms.status || "").toLowerCase();
      out.push({
        id: ms.id, userId: typeof ms.user === "object" ? ms.user?.id : ms.user, email: String(ms.email || "").trim().toLowerCase(), name: "",
        status, active: typeof ms.valid === "boolean" ? ms.valid : ["active", "trialing", "past_due"].includes(status),
        discordId: ms.discord?.id ? String(ms.discord.id) : null, discordUsername: ms.discord?.username || null,
        product: typeof ms.product === "object" ? ms.product?.title || ms.product?.name : null, priceCents: null,
        cancelAtPeriodEnd: !!ms.cancel_at_period_end, canceledAt: whopTime(ms.canceled_at),
        createdAt: whopTime(ms.created_at), periodEnd: whopTime(ms.renewal_period_end || ms.expires_at),
      });
    }
    const p = body?.pagination;
    if (!list.length || (p && p.current_page >= p.total_page) || (!p && list.length < 50)) break;
  }
  return { list: out, users: null };
}
async function refreshWhopIndex() {
  if (!process.env.WHOP_API_KEY) { whopIndex.error = "WHOP_API_KEY not set"; return; }
  if (whopIndex.building) return;
  whopIndex.building = true;
  const started = Date.now();
  try {
    let res;
    try { res = await loadWhopV1(); whopIndex.api = "v1"; }
    catch (e) {
      if (![401, 403, 404].includes(e.status)) throw e;
      console.log(`Whop v1 API refused (${e.message}); trying v2`);
      res = await loadWhopV2(); whopIndex.api = "v2";
    }
    const byEmail = new Map();
    let noEmail = 0;
    for (const x of res.list) {
      if (!x.email) { noEmail++; continue; }
      if (x.discordId && x.discordUsername && !discordNames.byId.has(x.discordId)) discordNames.byId.set(x.discordId, x.discordUsername);
      const m = byEmail.get(x.email) || {
        id: `whop:${x.userId || x.email}`, source: "Whop", fullName: x.name || "", email: x.email,
        phoneNumber: null, discordUserId: null, orders: [], subscriptions: [],
      };
      if (x.discordId && (x.active || !m.discordUserId)) m.discordUserId = x.discordId;
      m.subscriptions.push({
        source: "Whop",
        whopMembershipId: x.id,
        canceledAt: x.cancelAtPeriodEnd ? x.canceledAt : null,
        active: x.active,
        autorenew: x.active && !x.cancelAtPeriodEnd,
        pastDue: x.status === "past_due",
        createdAt: x.createdAt,
        activatedAt: x.createdAt,
        expiresAt: x.periodEnd,
        trialStartAt: null,
        trialEndAt: x.status === "trialing" ? x.periodEnd : null,
        plan: { name: `${x.product || "Whop membership"} [Whop]`, priceCents: x.priceCents, intervalUnit: null, intervalCount: 1 },
      });
      byEmail.set(x.email, m);
    }
    whopIndex.byEmail = byEmail;
    whopIndex.ready = true;
    whopIndex.builtAt = Date.now();
    whopIndex.error = null;
    whopIndex.count = byEmail.size;
    const vals = [...byEmail.values()];
    const activeN = vals.filter((m) => m.subscriptions.some((s) => s.active)).length;
    const withDiscord = vals.filter((m) => m.discordUserId).length;
    console.log(`Whop index (${whopIndex.api}): ${byEmail.size} members, ${activeN} active, ${withDiscord} with Discord linked, from ${res.list.length} memberships${noEmail ? ` (${noEmail} without an email skipped)` : ""}, ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    whopIndex.error = String(e.message || e).slice(0, 300);
    console.error("Whop index refresh failed:", whopIndex.error);
  } finally {
    whopIndex.building = false;
  }
}

// Manual: POST /admin/whop-sync (header x-admin-token) -> reload Whop members now
app.post("/admin/whop-sync", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  await refreshWhopIndex();
  res.json({ api: whopIndex.api, members: whopIndex.count, error: whopIndex.error });
});

// A LaunchPass and/or Whop member for this email (merged if they're on both)
function externalMember(email) {
  const e = (email || "").trim().toLowerCase();
  const lp = lpIndex.byEmail.get(e);
  const w = whopIndex.byEmail.get(e);
  if (lp && w) return { ...lp, discordUserId: lp.discordUserId || w.discordUserId, orders: [...lp.orders, ...w.orders], subscriptions: [...lp.subscriptions, ...w.subscriptions] };
  return lp || w || null;
}
const isExternalSub = (s) => s?.source === "LaunchPass" || s?.source === "Whop";
function hasWhop(m) { return (m?.subscriptions || []).some((s) => s.source === "Whop"); }
function paysThrough(m) {
  const src = new Set((m?.subscriptions || []).map((s) => (isExternalSub(s) ? s.source : "Memberful")));
  if (!String(m?.id || "").match(/^(lp|whop):/)) src.add("Memberful");
  return [...src].join(" and ") || "unknown";
}
// Discord IDs with an active LaunchPass or Whop membership (they get the same roles,
// so the role auto fix must never take access away from them)
function externalActiveDiscordIds() {
  const ids = new Set();
  for (const idx of [lpIndex, whopIndex]) for (const m of idx.byEmail.values()) {
    if (m.discordUserId && (m.subscriptions || []).some((s) => s.active)) ids.add(String(m.discordUserId));
  }
  for (const v of lpDiscord.byEmail.values()) if (v.active) {
    const lp = [...lpIndex.byEmail.values()].find((m) => String(m.discordUserId) === v.discordId);
    if (!lp || (lp.subscriptions || []).some((s) => s.active)) ids.add(v.discordId);
  }
  return ids;
}

// A Memberful member with any LaunchPass or Whop subscriptions (same email) folded in
function withLaunchPass(m) {
  const lp = externalMember(m?.email);
  if (!lp) return m;
  return {
    ...m,
    discordUserId: m.discordUserId || lp.discordUserId || null,
    stripeCustomerId: lp.stripeCustomerId,
    affiliate: lp.affiliate,
    orders: [...(m.orders || []), ...lp.orders],
    subscriptions: [...(m.subscriptions || []), ...lp.subscriptions],
  };
}

// Every member to sync: Memberful members (plus their LaunchPass/Whop subs) and LaunchPass- or Whop-only members
function* allBillingMembers() {
  const memberfulEmails = new Set();
  for (const m of memberIndex.byId.values()) {
    const e = (m.email || "").trim().toLowerCase();
    if (e) memberfulEmails.add(e);
    yield withLaunchPass(m);
  }
  const extEmails = new Set([...lpIndex.byEmail.keys(), ...whopIndex.byEmail.keys()]);
  for (const e of extEmails) if (!memberfulEmails.has(e)) yield externalMember(e);
}

function hasLaunchPass(m) {
  return (m?.subscriptions || []).some((s) => s.source === "LaunchPass");
}

// Manual: POST /admin/launchpass-sync (header x-admin-token) -> reload LaunchPass and run the billing sync
app.post("/admin/launchpass-sync", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  await refreshLaunchPassIndex();
  if (memberIndex.ready) syncBillingToHubSpot().catch((e) => console.error("Billing sync failed:", e));
  res.json({ launchpass_members: lpIndex.byEmail.size, error: lpIndex.error, billing_sync_started: memberIndex.ready });
});

// Build at startup, pick up new members hourly, full rebuild every 24 hours

// ---------------------------------------------------------------------------
// Saved state (Postgres, optional: DATABASE_URL). Lets a restart pick up where it left off
// instead of starting from nothing: the member list (ready in seconds, not ~20 minutes),
// what was last sent to HubSpot (no re-push of ~30k contacts), auto-renew-off tracking,
// and Discord usernames. Without DATABASE_URL everything works as before.
// ---------------------------------------------------------------------------
const db = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, ssl: /sslmode=require/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined })
  : null;
const memberHashes = new Map(); // member id -> hash of what's saved
const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

async function dbInit() {
  await db.query(`CREATE TABLE IF NOT EXISTS bridge_state (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`CREATE TABLE IF NOT EXISTS bridge_members (id TEXT PRIMARY KEY, data JSONB NOT NULL, hash TEXT NOT NULL)`);
}
async function saveState(key, value) {
  if (!db) return;
  try {
    await db.query(
      `INSERT INTO bridge_state (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    );
  } catch (e) { console.error(`Saved state: couldn't save ${key}:`, String(e.message || e).slice(0, 200)); }
}
async function loadState(key) {
  const r = await db.query(`SELECT value, updated_at FROM bridge_state WHERE key = $1`, [key]);
  return r.rows[0] || null;
}

async function saveMembers() {
  if (!db || !memberIndex.ready) return;
  const started = Date.now();
  try {
    const ids = [], datas = [], hashes = [];
    for (const [id, m] of memberIndex.byId) {
      const json = JSON.stringify(m);
      const h = md5(json);
      if (memberHashes.get(id) === h) continue;
      ids.push(String(id)); datas.push(json); hashes.push(h);
    }
    for (let i = 0; i < ids.length; i += 1000) {
      await db.query(
        `INSERT INTO bridge_members (id, data, hash)
         SELECT * FROM unnest($1::text[], $2::jsonb[], $3::text[])
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, hash = EXCLUDED.hash`,
        [ids.slice(i, i + 1000), datas.slice(i, i + 1000), hashes.slice(i, i + 1000)]
      );
      for (let j = i; j < Math.min(i + 1000, ids.length); j++) memberHashes.set(ids[j], hashes[j]);
    }
    const gone = [...memberHashes.keys()].filter((id) => !memberIndex.byId.has(id));
    if (gone.length) {
      await db.query(`DELETE FROM bridge_members WHERE id = ANY($1::text[])`, [gone]);
      gone.forEach((id) => memberHashes.delete(id));
    }
    await saveState("member_index", { builtAt: memberIndex.builtAt, cursor: memberIndex.cursor, count: memberIndex.byId.size });
    console.log(`Saved state: ${ids.length} members changed, ${gone.length} removed (${Math.round((Date.now() - started) / 1000)}s)`);
  } catch (e) { console.error("Saved state: member save failed:", String(e.message || e).slice(0, 200)); }
}

async function saveBillingState() {
  await saveState("billing", {
    lastSent: [...billingState.lastSent], lastSentMembership: [...billingState.lastSentMembership],
    prevAutoRenew: [...billingState.prevAutoRenew], offDate: [...billingState.offDate], primed: billingState.primed,
  });
}
async function saveDiscordNames() {
  await saveState("discord_names", { byId: [...discordNames.byId], checkedAt: [...discordNames.checkedAt] });
}

// Runs once at start, before the first hourly refresh
const stateReady = (async () => {
  if (!db) { console.log("Saved state: off (no DATABASE_URL)"); return; }
  const started = Date.now();
  try {
    await dbInit();
    const meta = await loadState("member_index");
    if (meta) {
      const r = await db.query(`SELECT id, data, hash FROM bridge_members`);
      const byId = new Map();
      for (const row of r.rows) { byId.set(row.id, row.data); memberHashes.set(row.id, row.hash); }
      if (byId.size > 1000) {
        memberIndex.byId = byId;
        memberIndex.cursor = meta.value.cursor || null;
        memberIndex.builtAt = Number(meta.value.builtAt) || 0;
        memberIndex.ready = true;
      }
    }
    const b = await loadState("billing");
    if (b) {
      const v = b.value;
      billingState.lastSent = new Map(v.lastSent || []);
      billingState.lastSentMembership = new Map(v.lastSentMembership || []);
      billingState.prevAutoRenew = new Map(v.prevAutoRenew || []);
      billingState.offDate = new Map(v.offDate || []);
      billingState.primed = !!v.primed;
    }
    const d = await loadState("discord_names");
    if (d) {
      discordNames.byId = new Map(d.value.byId || []);
      discordNames.checkedAt = new Map(d.value.checkedAt || []);
    }
    console.log(`Saved state: loaded ${memberIndex.byId.size} members (from ${memberIndex.builtAt ? new Date(memberIndex.builtAt).toISOString() : "never"}), ` +
      `${billingState.lastSent.size} billing records, ${discordNames.byId.size} Discord names in ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (e) {
    console.error("Saved state: load failed, starting fresh:", String(e.message || e).slice(0, 300));
  }
})();

// Full refresh at startup and every hour (so billing changes like auto-renew are caught),
// then push billing facts to HubSpot contacts
async function refreshAndSyncBilling() {
  await stateReady;
  await refreshMemberIndex({ full: true });
  await saveMembers();
  await refreshLaunchPassIndex();
  await refreshWhopIndex();
  // Runs in the background (Discord lookups are slow) so billing isn't held up;
  // usernames found this hour are written on the next hourly sync
  if (memberIndex.ready && !discordNames.running) {
    discordNames.running = true;
    refreshDiscordNames().then(saveDiscordNames).finally(() => { discordNames.running = false; });
  }
  if (memberIndex.ready) await syncBillingToHubSpot().catch((e) => console.error("Billing sync failed:", e));
  if (memberIndex.ready) await saveBillingState();
  if (MERGE.enabled) await sweepDuplicateTickets().catch((e) => console.error("Duplicate ticket sweep failed:", e));
  if (memberIndex.ready) await refreshOpenTicketSummaries().catch((e) => console.error("Ticket summaries failed:", e));
  if (memberIndex.ready) await syncActiveMembersToSlickText().catch((e) => console.error("SlickText sync failed:", e));
}
setTimeout(refreshAndSyncBilling, 30 * 1000);
setInterval(refreshAndSyncBilling, 60 * 60 * 1000);
// Load LaunchPass (+ its Discord log) and Whop members soon after a restart, not an hour later
stateReady.then(() => new Promise((r) => setTimeout(r, 30 * 1000)))
  .then(() => Promise.all([refreshLaunchPassIndex(), refreshWhopIndex()]))
  .catch((e) => console.error("Startup LaunchPass/Whop load failed:", e));


// ---------------------------------------------------------------------------
// Billing facts -> HubSpot contacts (hourly, after the member index refresh)
// So HubSpot's AI agent (and your team) can see plan, auto-renew, last payment,
// access end date, and when auto-renew was turned off, right on the contact.
// Only members who are active or ended within the last 120 days are synced,
// and only contacts whose billing facts changed are written.
// ---------------------------------------------------------------------------

const billingState = { lastSent: new Map(), lastSentMembership: new Map(), prevAutoRenew: new Map(), offDate: new Map(), primed: false };

function primarySub(m) {
  const subs = sortSubs(m.subscriptions);
  return subs[0] || null;
}

function billingFacts(m) {
  const sub = primarySub(m);
  if (!sub) return null;
  const now = Date.now() / 1000;
  const onTrial = sub.active && sub.trialEndAt && sub.trialEndAt > now;
  let status = "ended";
  if (sub.active && sub.pastDue) status = "past_due";
  else if (onTrial) status = "trial";
  else if (sub.active && !sub.autorenew) status = "canceled_with_access";
  else if (sub.active) status = "active";

  const paid = (m.orders || []).filter((o) => o.status === "completed" && (o.totalCents || 0) > 0)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const lastPaid = paid[0];
  const firstSub = (m.subscriptions || []).reduce((min, x) => (x.createdAt && (!min || x.createdAt < min) ? x.createdAt : min), 0);
  const price = planPrice(sub.plan);

  return {
    hdn_plan: `${sub.plan?.name || "Unknown plan"}${price ? ` (${price})` : ""}`,
    hdn_membership_status: status,
    hdn_auto_renew: sub.active && sub.autorenew ? "true" : "false",
    hdn_last_payment_date: lastPaid ? String(prDateMs(lastPaid.createdAt)) : "",
    hdn_last_payment_amount: lastPaid ? String(lastPaid.totalCents / 100) : "",
    hdn_access_ends: (onTrial ? sub.trialEndAt : sub.expiresAt) ? String(prDateMs(onTrial ? sub.trialEndAt : sub.expiresAt)) : "",
    hdn_member_since: firstSub ? String(prDateMs(firstSub)) : "",
    hdn_discord_user_id: m.discordUserId ? String(m.discordUserId) : "",
    // Yes/No only when the server's member list was read in the last 3 hours; blank with no Discord linked
    ...(!m.discordUserId ? { hdn_discord_in_server: "" }
      : discordNames.inServer && Date.now() - (discordNames.inServerAt || 0) < 3 * 60 * 60 * 1000
        ? { hdn_discord_in_server: discordNames.inServer.has(String(m.discordUserId)) ? "yes" : "no" } : {}),
    // Only written when we know it, so a username a member typed on a form isn't wiped
    ...(m.discordUserId && discordNames.byId.get(String(m.discordUserId))
      ? { discord_username: discordNames.byId.get(String(m.discordUserId)) } : {}),
    // Keep the older Memberful properties current too, since existing lists and
    // marketing-status workflows still use them (the old Zaps that wrote them are off).
    // Left alone when the main plan is a LaunchPass one, so Memberful-only lists don't change.
    ...(isExternalSub(sub) ? {} : {
      memberful_member_status: { active: "Active", trial: "Trial Active", past_due: "Past Due", canceled_with_access: "Cancelled", ended: "Cancelled" }[status],
      memberful_plan_name: sub.plan?.name || "",
      memberful_subscription_expires: sub.expiresAt ? String(prDateMs(sub.expiresAt)) : "",
    }),
  };
}


function membershipProps(m, f) {
  const day = (ms) => (ms ? new Date(Number(ms)).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
  const off = billingState.offDate.get(m.id);
  return {
    member_email: (m.email || "").toLowerCase(),
    member_name: m.fullName || "",
    billing_summary: billingSummaryText(m),
    plan: f.hdn_plan,
    membership_status: STATUS_TEXT[f.hdn_membership_status],
    auto_renew: f.hdn_auto_renew === "true" ? "ON" : "OFF",
    last_payment: f.hdn_last_payment_amount ? `$${Number(f.hdn_last_payment_amount).toFixed(2)} on ${day(f.hdn_last_payment_date)}` : "none on record",
    access_ends: day(f.hdn_access_ends),
    auto_renew_turned_off_on: off ? day(off) : f.hdn_auto_renew === "true" ? "n/a (still on)" : "not recorded (before Oct 2026)",
    discord_connected: m.discordUserId ? "Yes" : "No",
    memberful_id: m.source === "LaunchPass" ? `none (LaunchPass only, Stripe ${m.stripeCustomerId})` : m.source === "Whop" ? "none (Whop only)" : String(m.id),
  };
}


// Upsert contacts in a batch; if HubSpot rejects some emails as invalid (e.g. "gmail.con"),
// drop just those and retry, so one bad email doesn't sink the other 99.
const badEmails = new Set();
async function upsertContactsBatch(inputs) {
  let list = inputs.filter((x) => !badEmails.has(x.id));
  for (let attempt = 0; attempt < 4 && list.length; attempt++) {
    try {
      await hubspot("POST", "/crm/v3/objects/contacts/batch/upsert", { inputs: list });
      return { written: list.length, skipped: inputs.length - list.length };
    } catch (e) {
      const msg = String(e.message || e);
      const found = [...msg.matchAll(/Email address ([^\s\\"]+) is invalid/g)].map((x) => x[1].toLowerCase());
      if (!found.length) throw e;
      found.forEach((f) => badEmails.add(f));
      list = list.filter((x) => !badEmails.has(x.id));
    }
  }
  // Still failing: send one at a time so the good ones get through
  let written = 0;
  for (const one of list) {
    try { await hubspot("POST", "/crm/v3/objects/contacts/batch/upsert", { inputs: [one] }); written++; }
    catch { badEmails.add(one.id); }
  }
  return { written, skipped: inputs.length - written };
}

async function syncBillingToHubSpot() {
  const now = Date.now() / 1000;
  const cutoff = now - 120 * 86400;
  const today = String(prDateMs(Math.floor(now)));
  const changed = [];
  const all = [];

  for (const m of allBillingMembers()) {
    const email = (m.email || "").trim().toLowerCase();
    if (!email || email.startsWith("test@")) continue;
    const sub = primarySub(m);
    if (!sub) continue;
    if (!sub.active && !(sub.expiresAt && sub.expiresAt > cutoff)) continue;

    // Detect auto-renew switching from on to off (the cancellation moment)
    const ar = !!(sub.active && sub.autorenew);
    const prev = billingState.prevAutoRenew.get(m.id);
    if (sub.source === "LaunchPass" && !ar && sub.canceledAt) {
      billingState.offDate.set(m.id, String(prDateMs(sub.canceledAt))); // Stripe records the exact day
    } else if (billingState.primed && prev === true && ar === false && !billingState.offDate.has(m.id)) {
      billingState.offDate.set(m.id, today);
    }
    if (ar === true) billingState.offDate.delete(m.id); // renewed / turned back on
    billingState.prevAutoRenew.set(m.id, ar);

    const facts = billingFacts(m);
    if (!facts) continue;
    if (billingState.offDate.has(m.id)) facts.hdn_auto_renew_off_date = billingState.offDate.get(m.id);

    const key = JSON.stringify(facts);
    all.push({ email, facts, key, m });
    if (billingState.lastSent.get(email) === key) continue;
    changed.push({ email, facts, key, m });
  }

  let written = 0, failed = 0;
  for (let i = 0; i < changed.length; i += 100) {
    const batch = changed.slice(i, i + 100);
    try {
      const r = await upsertContactsBatch(
        batch.map((c) => ({ idProperty: "email", id: c.email, properties: { email: c.email, ...c.facts, memberful_last_updated: today } }))
      );
      for (const c of batch) if (!badEmails.has(c.email)) billingState.lastSent.set(c.email, c.key);
      written += r.written;
      failed += r.skipped;
    } catch (e) {
      failed += batch.length;
      console.error("Billing sync batch failed:", String(e.message || e).slice(0, 300));
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  billingState.primed = true;
  console.log(`Billing sync: ${written} contacts updated, ${failed} skipped (${badEmails.size} invalid emails like "gmail.con"), ${billingState.offDate.size} cancellations tracked`);

  // Same facts into the "HDN Membership" custom object, which HubSpot's AI agent can search
  const objectType = process.env.HDN_MEMBERSHIP_OBJECT; // e.g. 2-12345678 (from the custom object's settings)
  if (objectType) {
    let ok = 0, bad = 0;
    const toSend = all.filter((c) => billingState.lastSentMembership.get(c.email) !== c.key);
    for (let i = 0; i < toSend.length; i += 100) {
      const batch = toSend.slice(i, i + 100);
      try {
        await hubspot("POST", `/crm/v3/objects/${objectType}/batch/upsert`, {
          inputs: batch.map((c) => ({ idProperty: "member_email", id: c.email, properties: membershipProps(c.m, c.facts) })),
        });
        for (const c of batch) billingState.lastSentMembership.set(c.email, c.key);
        ok += batch.length;
      } catch (e) {
        bad += batch.length;
        console.error("Membership object sync failed:", String(e.message || e).slice(0, 300));
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    console.log(`Membership records: ${ok} updated, ${bad} failed`);
  }
}

function normName(s) {
  return (s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

// Every word of the search must match a word of the member's name (or the start
// of one, for 3+ letters), in any order. Also matches emails like "johnsmith88@".
function searchMembersByName(query) {
  const q = normName(query).split(" ").filter(Boolean);
  if (!q.length) return [];
  const joined = q.join("");
  const out = [];
  for (const m of memberIndex.byId.values()) {
    const words = normName(m.fullName).split(" ").filter(Boolean);
    const nameHit = q.every((t) => words.some((w) => w === t || (t.length >= 3 && w.startsWith(t))));
    const local = (m.email || "").toLowerCase().split("@")[0].replace(/[^a-z0-9]/g, "");
    const emailHit = q.length >= 2 && joined.length >= 6 && local.includes(joined);
    if (nameHit || emailHit) out.push(m);
  }
  return out;
}

function fmtDate(unixSeconds) {
  return unixSeconds ? new Date(unixSeconds * 1000).toISOString().slice(0, 10) : "?";
}

function describeMember(m) {
  const subs = m.subscriptions || [];
  const active = subs.filter((s) => s.active);
  const first = subs.reduce((min, s) => (s.createdAt && (!min || s.createdAt < min) ? s.createdAt : min), 0);
  const lastEnd = subs.reduce((max, s) => (s.expiresAt && s.expiresAt > max ? s.expiresAt : max), 0);
  const status = active.length
    ? `ACTIVE: ${active.map((s) => s.plan?.name).join(", ")}`
    : subs.length
    ? `inactive (last access ended ${fmtDate(lastEnd)})`
    : "no subscriptions";
  return { status, joined: first ? fmtDate(first) : "?", active: active.length > 0 };
}

async function runNameSearch(ticketId) {
  const ticket = await hubspot(
    "GET",
    `/crm/v3/objects/tickets/${ticketId}?properties=memberful_name_search&associations=contacts`
  );
  const contactId = ticket.associations?.contacts?.results?.[0]?.id || null;
  let activeEmail = "";
  let contactName = "";
  if (contactId) {
    const c = await hubspot("GET", `/crm/v3/objects/contacts/${contactId}?properties=email,firstname,lastname`);
    activeEmail = (c.properties?.email || "").trim().toLowerCase();
    contactName = `${c.properties?.firstname || ""} ${c.properties?.lastname || ""}`.trim();
  }
  const query = (ticket.properties?.memberful_name_search || "").trim() || contactName;

  let body;
  if (!query) {
    body = "No name to search. Fill in <b>Memberful name search</b> (or the contact's first and last name) and try again.";
  } else if (!memberIndex.ready) {
    refreshMemberIndex({ full: true });
    body = "The member list is still loading (this takes a few minutes after the bridge restarts). Try again in about 5 minutes.";
  } else {
    if (Date.now() - memberIndex.builtAt > 10 * 60 * 1000) await refreshMemberIndex(); // grab brand-new signups
    const hits = searchMembersByName(query);
    if (!hits.length) {
      body = `No Memberful accounts found for "${query}". Try just the last name, or a different spelling.`;
    } else {
      const shown = hits.slice(0, 25);
      const discordLines = await Promise.all(shown.map((m) => discordStatus(m.discordUserId, (m.subscriptions || []).filter((x) => x.active && !isExternalSub(x)))));
      const rows = shown.map((m, i) => {
        const d = describeMember(m);
        const email = (m.email || "").toLowerCase();
        const tag = email === activeEmail ? " <b>(this ticket's contact, protected)</b>" : "";
        const subs = sortSubs(m.subscriptions);
        const subText = subs.length ? subs.map((x) => `&nbsp;&nbsp;• ${subLine(x)}`).join("<br>") : "&nbsp;&nbsp;• no subscriptions";
        const dc = discordLines[i]?.summary ? `<br>&nbsp;&nbsp;• Discord: ${discordLines[i].summary}` : "";
        return `<b>${m.fullName || "no name"}</b> | ${email || "no email"} | joined ${d.joined}${tag}<br>${subText}${dc}`;
      });
      const candidates = shown
        .filter((m) => !describeMember(m).active && (m.email || "").toLowerCase() !== activeEmail)
        .map((m) => m.email.toLowerCase());
      body =
        `Found ${hits.length} account(s) matching "${query}"${hits.length > 25 ? " (showing the first 25)" : ""}:<br><br>` +
        rows.join("<br><br>") +
        "<br><br><b>Inactive matches you could clean up:</b><br>" +
        (candidates.length ? candidates.join(", ") : "none") +
        "<br><br>Same name doesn't always mean same person. Confirm each one is really this member " +
        "(same phone, same Discord, or they told you), paste only those emails into <b>Old Memberful emails</b>, " +
        "then set Duplicate cleanup to <b>Preview</b>.";
    }
  }

  await addNote(ticketId, contactId, `<b>Memberful name search</b><br>${body}`);
  await hubspot("PATCH", `/crm/v3/objects/tickets/${ticketId}`, { properties: { duplicate_cleanup: "" } });
}


// ---------------------------------------------------------------------------
// Billing summary on tickets (for HubSpot's AI agent)
// HubSpot's agent actions can't read contact properties, but they can search
// tickets. So when a ticket is created (and hourly while it's open), the bridge
// writes the member's email and a plain-English billing summary onto the ticket.
// ---------------------------------------------------------------------------

const MEMBER_BY_EMAIL = `
  query ($email: String!) {
    memberByEmail(email: $email) {
      id fullName email discordUserId
      orders { createdAt totalCents status }
      subscriptions { ${SUB_FIELDS} }
    }
  }`;

async function findMemberForBilling(email) {
  const e = (email || "").trim().toLowerCase();
  if (!e) return null;
  if (memberIndex.ready) {
    for (const m of memberIndex.byId.values()) if ((m.email || "").toLowerCase() === e) return withLaunchPass(m);
  }
  const { data } = await memberful(MEMBER_BY_EMAIL, { email: e });
  if (data?.memberByEmail) return withLaunchPass(data.memberByEmail);
  return externalMember(e);
}

const STATUS_TEXT = {
  active: "Active",
  trial: "Free trial",
  past_due: "Active but PAST DUE (last payment failed)",
  canceled_with_access: "Canceled (auto-renew off), still has access",
  ended: "Ended",
};

function billingSummaryText(m) {
  const f = billingFacts(m);
  if (!f) return `Member: ${m.fullName || ""} (${m.email}). No subscriptions on file.`;
  const day = (ms) => (ms ? new Date(Number(ms)).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : null);
  const off = billingState.offDate.get(m.id);
  const ends = day(f.hdn_access_ends);
  const lines = [
    `Member: ${m.fullName || "(no name)"} (${m.email})${f.hdn_member_since ? `, member since ${day(f.hdn_member_since)}` : ""}`,
    `Plan: ${f.hdn_plan}`,
    `Status: ${STATUS_TEXT[f.hdn_membership_status]}${ends ? (f.hdn_membership_status === "ended" ? `, access ended ${ends}` : f.hdn_auto_renew === "true" ? `, next renewal ${ends}` : `, access until ${ends}`) : ""}`,
    `Auto-renew: ${f.hdn_auto_renew === "true" ? "ON (will be charged on the renewal date)" : "OFF (will not be charged again)"}`,
    `Last payment: ${f.hdn_last_payment_amount ? `$${Number(f.hdn_last_payment_amount).toFixed(2)} on ${day(f.hdn_last_payment_date)}` : "none on record"}`,
    `Auto-renew turned off on: ${off ? day(off) : f.hdn_auto_renew === "true" ? "n/a (still on)" : "not recorded (canceled before Oct 2026 tracking began)"}`,
    `Discord: ${m.discordUserId ? `connected${discordNames.byId.get(String(m.discordUserId)) ? ` as @${discordNames.byId.get(String(m.discordUserId))}` : ""} (ID ${m.discordUserId})` : `NOT connected (${paysThrough(m)})`}`,
  ];
  if (hasLaunchPass(m)) {
    const lpSubs = sortSubs(m.subscriptions.filter((s) => s.source === "LaunchPass"));
    lines.push(
      `LaunchPass: ${lpSubs.map(subLine).join(" | ")}`,
      `Pays through: ${
        m.source === "LaunchPass" ? "LaunchPass only (no Memberful account)"
        : m.subscriptions.some((s) => s.active && !isExternalSub(s)) && lpSubs.some((s) => s.active)
          ? "BOTH Memberful and LaunchPass, each with an active plan. Check for double billing"
          : "LaunchPass and Memberful (has a Memberful account too, but only one of them has an active plan)"
      }`,
      `To cancel or refund a LaunchPass plan: do it in Stripe (customer ${m.stripeCustomerId}), not Memberful. LaunchPass's admin can't cancel members who are on a trial.`,
    );
    if (m.affiliate) lines.push(`Referred by affiliate: ${m.affiliate}`);
  }
  if (hasWhop(m)) {
    lines.push(
      `Whop: ${sortSubs(m.subscriptions.filter((s) => s.source === "Whop")).map(subLine).join(" | ")}`,
      `Pays through: ${paysThrough(m)}. To cancel or refund a Whop plan: do it in the Whop dashboard, not Memberful.`,
    );
  }
  if (m.source !== "LaunchPass" && m.source !== "Whop") {
    lines.push(`Rule: Memberful never charges a renewal on a canceled subscription, so any payment that went through was made while auto-renew was ON.`);
  }
  lines.push(`Updated: ${day(prDateMs(Math.floor(Date.now() / 1000)))}`);
  return lines.join("\n");
}

async function summarizeTicket(ticketId) {
  const t = await hubspot("GET", `/crm/v3/objects/tickets/${ticketId}?properties=hs_pipeline_stage&associations=contacts`);
  const contactId = t.associations?.contacts?.results?.[0]?.id;
  if (!contactId) return { ticketId, skipped: "no contact" };
  const c = await hubspot("GET", `/crm/v3/objects/contacts/${contactId}?properties=email`);
  const email = (c.properties?.email || "").trim().toLowerCase();
  if (!email) return { ticketId, skipped: "contact has no email" };
  const m = await findMemberForBilling(email);
  const summary = m
    ? billingSummaryText(m)
    : `No Memberful, LaunchPass or Whop account found for ${email}. They may have joined with a different email. Ask for the email they used to sign up.`;
  await hubspot("PATCH", `/crm/v3/objects/tickets/${ticketId}`, {
    properties: { hdn_member_email: email, hdn_billing_summary: summary },
  });
  // Also make sure this member has an up-to-date HDN Membership record right away,
  // so the AI agent can find them even before the next hourly sync
  if (m && process.env.HDN_MEMBERSHIP_OBJECT) {
    const facts = billingFacts(m);
    if (facts) {
      await hubspot("POST", `/crm/v3/objects/${process.env.HDN_MEMBERSHIP_OBJECT}/batch/upsert`, {
        inputs: [{ idProperty: "member_email", id: email, properties: membershipProps({ ...m, email }, facts) }],
      }).catch((e) => console.error("Membership record upsert failed:", String(e.message || e).slice(0, 200)));
    }
  }
  return { ticketId, email, found: !!m };
}

// Hourly (after the billing sync): refresh open tickets touched in the last 14 days
async function refreshOpenTicketSummaries() {
  const since = Date.now() - 14 * 86400 * 1000;
  let after, done = 0;
  for (let page = 0; page < 5; page++) {
    const r = await hubspot("POST", "/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [
        { propertyName: "hs_pipeline_stage", operator: "NEQ", value: "4" },
        { propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(since) },
      ] }],
      properties: ["hs_pipeline_stage"],
      limit: 100,
      ...(after ? { after } : {}),
    });
    for (const t of r.results || []) {
      try { await summarizeTicket(t.id); done++; } catch (e) { console.error("Ticket summary failed", t.id, String(e.message || e).slice(0, 200)); }
      await new Promise((res) => setTimeout(res, 250));
    }
    after = r.paging?.next?.after;
    if (!after) break;
  }
  console.log(`Ticket billing summaries refreshed: ${done}`);
}

// Manual: POST /admin/ticket-billing {"ticketId":"123"} or {"mode":"open"} (header x-admin-token)
app.post("/admin/ticket-billing", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  try {
    if (body.ticketId) return res.json(await summarizeTicket(String(body.ticketId)));
    if (body.mode === "open") { refreshOpenTicketSummaries(); return res.json({ started: true }); }
    res.status(400).json({ error: 'send {"ticketId":"..."} or {"mode":"open"}' });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});


// One-time: create the "HDN Membership" custom object (needs scope crm.schemas.custom.write)
//   POST /admin/create-membership-object   header x-admin-token
app.post("/admin/create-membership-object", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  const text = (name, label, extra = {}) => ({ name, label, type: "string", fieldType: "text", ...extra });
  try {
    const schema = await hubspot("POST", "/crm/v3/schemas", {
      name: "hdn_membership",
      labels: { singular: "HDN Membership", plural: "HDN Memberships" },
      primaryDisplayProperty: "member_email",
      secondaryDisplayProperties: ["membership_status"],
      searchableProperties: ["member_email", "member_name"],
      requiredProperties: ["member_email"],
      associatedObjects: ["CONTACT", "TICKET"],
      properties: [
        text("member_email", "Member email", { hasUniqueValue: true }),
        text("member_name", "Member name"),
        { name: "billing_summary", label: "Billing summary", type: "string", fieldType: "textarea" },
        text("plan", "Plan"),
        text("membership_status", "Membership status"),
        text("auto_renew", "Auto-renew"),
        text("last_payment", "Last payment"),
        text("access_ends", "Access ends / renews on"),
        text("auto_renew_turned_off_on", "Auto-renew turned off on"),
        text("discord_connected", "Discord connected"),
        text("memberful_id", "Memberful member ID"),
      ],
    });
    res.json({ objectTypeId: schema.objectTypeId, fullyQualifiedName: schema.fullyQualifiedName, next: "Set HDN_MEMBERSHIP_OBJECT to objectTypeId in Railway" });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});


// Manual: POST /admin/membership {"email":"x@y.com"} -> create/refresh that member's HDN Membership record
app.post("/admin/membership", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "email required" });
  if (!process.env.HDN_MEMBERSHIP_OBJECT) return res.status(400).json({ error: "HDN_MEMBERSHIP_OBJECT is not set in Railway" });
  try {
    const m = await findMemberForBilling(email);
    if (!m) return res.json({ email, found: false });
    const facts = billingFacts(m);
    if (!facts) return res.json({ email, found: true, written: false, reason: "no subscriptions" });
    await hubspot("POST", `/crm/v3/objects/${process.env.HDN_MEMBERSHIP_OBJECT}/batch/upsert`, {
      inputs: [{ idProperty: "member_email", id: email, properties: membershipProps({ ...m, email }, facts) }],
    });
    res.json({ email, found: true, written: true, summary: billingSummaryText({ ...m, email }) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------------------------------------------------------------------------
// Billing actions from a HubSpot ticket (team-only)
//
// Agents set "Billing action" on a ticket. Preview first, then Confirm:
//   - Cancel auto-renew: Memberful subscriptionSetAutoRenew(false), or for a
//     LaunchPass plan, Stripe cancel_at_period_end. They keep access until the
//     end of what they paid for (or the end of their trial). Nothing is refunded.
//   - Extend access by N days (1-30, "Billing action days"): Memberful
//     subscriptionChangeExpirationTime(+N days). LaunchPass: only for members on
//     a trial (moves the trial end); paid LaunchPass plans are left to Asia.
// "Billing action plan #" picks which active plan when they have more than one.
// Confirm only works within 30 minutes of a Preview for the same plan and days.
// Every preview and change is logged as a ticket note with who did it.
// No refunds and no immediate cancellations here: those stay with Asia.
// Env: STRIPE_WRITE_KEY (restricted key, Subscriptions: Write) for LaunchPass.
// ---------------------------------------------------------------------------

const SET_AUTORENEW = `mutation ($id: ID!, $autorenew: Boolean!) { subscriptionSetAutoRenew(id: $id, autorenew: $autorenew) { subscription { ${SUB_FIELDS} } } }`;
const CHANGE_EXPIRATION = `mutation ($id: ID!, $expiresAt: Int!) { subscriptionChangeExpirationTime(id: $id, expiresAt: $expiresAt) { subscription { ${SUB_FIELDS} } } }`;
const BILLING_ACTION_PROPS = ["billing_action", "billing_action_days", "billing_action_plan_number", "billing_action_refund_amount", "refund_approved_by_asia"];
const pendingBillingActions = new Map(); // ticketId -> { action, subKey, days, at }
const MAX_EXTEND_DAYS = 30;

async function stripeWrite(path, params) {
  const r = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.STRIPE_WRITE_KEY}`, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": STRIPE_API_VERSION },
    body: new URLSearchParams(params),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Stripe ${r.status}: ${body?.error?.message}`);
  return body;
}

// Live data (not the hourly index), so the preview and the change see the current state
async function liveMemberForEmail(email) {
  const { data, errors } = await memberful(MEMBER_BY_EMAIL, { email });
  if (errors) throw new Error(`Memberful: ${errors[0]?.message}`);
  let m = data?.memberByEmail ? { ...data.memberByEmail, email } : null;
  if (process.env.STRIPE_READ_KEY) {
    const lp = externalMember(email);
    if (lp) {
      // Re-read each LaunchPass subscription from Stripe
      const subs = [];
      for (const s of lp.subscriptions) {
        try { subs.push(await lpToSub(await stripeGet(`/subscriptions/${s.stripeSubscriptionId}`))); } catch { subs.push(s); }
      }
      const fresh = { ...lp, subscriptions: subs };
      lpIndex.byEmail.set(email, fresh);
    }
  }
  if (m) return withLaunchPass(m);
  return externalMember(email);
}

async function hubspotUserName(sourceId) {
  const id = String(sourceId || "").match(/userId:(\d+)/)?.[1];
  if (!id) return "someone on the team";
  try {
    const o = await hubspot("GET", `/crm/v3/owners/${id}?idProperty=userId`);
    return `${o.firstName || ""} ${o.lastName || ""}`.trim() || o.email || `user ${id}`;
  } catch { return `user ${id}`; }
}

function subKeyOf(s) {
  return s.source === "LaunchPass" ? `lp:${s.stripeSubscriptionId}` : `mf:${s.id}`;
}

// What would happen, in plain English, or why it can't be done
function planBillingAction(action, s, days) {
  const now = Date.now() / 1000;
  const lp = s.source === "LaunchPass";
  const onTrial = s.active && s.trialEndAt && s.trialEndAt > now;
  const label = `${s.plan?.name || "plan"}${planPrice(s.plan) ? ` (${planPrice(s.plan)})` : ""}`;
  if (action === "cancel") {
    if (!s.active) return { error: `${label} has already ended. Nothing to cancel.` };
    if (!s.autorenew) return { error: `${label} already has auto-renew OFF. They won't be charged again; access ends ${longDate(onTrial ? s.trialEndAt : s.expiresAt)}.` };
    if (lp && !process.env.STRIPE_WRITE_KEY) return { error: "LaunchPass cancellations aren't switched on yet (STRIPE_WRITE_KEY isn't set). Ask Asia." };
    const until = longDate(onTrial ? s.trialEndAt : s.expiresAt);
    return { text: `Turn OFF auto-renew on <b>${label}</b>${lp ? " (LaunchPass, in Stripe)" : " (Memberful)"}. They won't be charged again and keep access until <b>${until}</b>${onTrial ? " (end of their free trial)" : ""}. No refund is issued.` };
  }
  if (action === "extend") {
    if (!Number.isInteger(days) || days < 1 || days > MAX_EXTEND_DAYS) return { error: `Set "Billing action days" to a whole number from 1 to ${MAX_EXTEND_DAYS} first.` };
    if (lp) {
      if (!process.env.STRIPE_WRITE_KEY) return { error: "LaunchPass changes aren't switched on yet (STRIPE_WRITE_KEY isn't set). Ask Asia." };
      if (!onTrial) return { error: `${label} is a paid LaunchPass plan. Extending paid LaunchPass plans isn't available here; ask Asia.` };
      const to = s.trialEndAt + days * 86400;
      return { text: `Extend the free trial on <b>${label}</b> (LaunchPass) by <b>${days} day(s)</b>: trial now ends <b>${longDate(to)}</b> instead of ${longDate(s.trialEndAt)}. ${s.autorenew ? "Their first charge moves to that date." : "Auto-renew is off, so they still won't be charged."}`, newEnd: to };
    }
    const base = Math.max(s.expiresAt || 0, now);
    const to = Math.floor(base + days * 86400);
    const was = s.expiresAt ? longDate(s.expiresAt) : "no end date";
    const charge = s.active && s.autorenew ? " Their next charge moves to that date too." : s.active ? " Auto-renew is off, so they won't be charged." : " This plan had ended, so this gives them access again without charging them.";
    return { text: `Extend <b>${label}</b> (Memberful) by <b>${days} day(s)</b>: access now runs until <b>${longDate(to)}</b> (was ${was}).${charge}`, newEnd: to };
  }
  return { error: "Unknown action." };
}

// Recent successful payments in Stripe for this email (Memberful and LaunchPass both charge through
// HDN's Stripe account), newest first
async function recentPayments(email) {
  // Uses the billing-actions key (Charges and Refunds + Customers), not the LaunchPass read key
  const key = process.env.STRIPE_WRITE_KEY;
  const cust = await stripeGet(`/customers/search?${new URLSearchParams({ query: `email:'${email.replace(/'/g, "")}'`, limit: "10" })}`, key);
  const charges = [];
  for (const c of cust.data || []) {
    const r = await stripeGet(`/charges?${new URLSearchParams({ customer: c.id, limit: "10" })}`, key);
    for (const ch of r.data || []) if (ch.status === "succeeded" && ch.paid) charges.push(ch);
  }
  return charges.sort((a, b) => b.created - a.created).slice(0, 5);
}

function paymentLine(ch, i) {
  const left = ch.amount - (ch.amount_refunded || 0);
  const refunded = ch.amount_refunded ? (left > 0 ? `, ${usd(ch.amount_refunded)} already refunded` : ", FULLY REFUNDED already") : "";
  const card = ch.payment_method_details?.card?.last4 ? `, card ending ${ch.payment_method_details.card.last4}` : "";
  const what = ch.description || ch.calculated_statement_descriptor || "";
  return `${i + 1}. ${usd(ch.amount)} on ${longDate(ch.created)}${what ? ` (${what})` : ""}${card}${refunded}${ch.disputed ? ", DISPUTED (don't refund, it's a chargeback)" : ""}`;
}

async function runRefund({ ticketId, confirm, email, pick, amountText, approved, say, who }) {
  if (!process.env.STRIPE_WRITE_KEY) return say("Refunds aren't switched on yet (STRIPE_WRITE_KEY isn't set). Ask Asia. Nothing was refunded.");
  const pays = await recentPayments(email);
  if (!pays.length) return say(`No payments found in Stripe for ${email}. Nothing was refunded.`);
  const list = pays.map(paymentLine).join("<br>");
  const ch = pays[pick - 1];
  if (!ch) return say(`"Billing action plan #" is ${pick}, but there are only ${pays.length} recent payment(s):<br>${list}<br><br>Nothing was refunded.`);
  const left = ch.amount - (ch.amount_refunded || 0);
  if (left <= 0) return say(`Payment #${pick} is already fully refunded.<br>${list}<br><br>Nothing was refunded.`);
  if (ch.disputed) return say(`Payment #${pick} is under a chargeback. Don't refund it: the bank already took the money back. Nothing was refunded.`);
  let cents = left;
  if (String(amountText || "").trim()) {
    cents = Math.round(Number(String(amountText).replace(/[$,\s]/g, "")) * 100);
    if (!Number.isFinite(cents) || cents <= 0) return say(`"Refund amount" (${amountText}) isn't a dollar amount. Leave it blank for a full refund. Nothing was refunded.`);
    if (cents > left) return say(`"Refund amount" is ${usd(cents)}, but only ${usd(left)} of payment #${pick} can still be refunded. Nothing was refunded.`);
  }
  const what = `Refund <b>${usd(cents)}</b>${cents < left ? " (partial)" : ""} of the ${usd(ch.amount)} payment on ${longDate(ch.created)} back to the card it came from. Banks usually show it in 5–10 business days. This can't be undone. It does <b>not</b> cancel their plan: use "Cancel auto-renew" too if they shouldn't be charged again.`;
  const asiaNote = `<b>Has Asia reviewed and approved this refund?</b> Ask in the Honey Drip Support Team group chat and tag her first. Only after she approves, tick <b>"Refund approved by Asia"</b> on this ticket.`;
  const subKey = `refund:${ch.id}:${cents}`;

  if (!confirm) {
    pendingBillingActions.set(ticketId, { action: "refund", subKey, days: 0, at: Date.now() });
    return say(`${email}<br><b>Preview:</b> ${what}<br><br>Recent payments (pick with "Billing action plan #"):<br>${list}<br><br>${asiaNote}<br><br>Nothing has changed yet. Then set "Billing action" to <b>Confirm refund</b> within 30 minutes.`);
  }
  if (!approved) return say(`${asiaNote}<br><br>The box isn't ticked, so nothing was refunded.`);
  const p = pendingBillingActions.get(ticketId);
  if (!p || p.action !== "refund" || p.subKey !== subKey || Date.now() - p.at > 30 * 60 * 1000) {
    return say(`No matching refund preview in the last 30 minutes (or the payment or amount changed since). Set "Billing action" to Preview refund first. Nothing was refunded.`);
  }
  pendingBillingActions.delete(ticketId);
  const r = await stripeWrite("/refunds", {
    charge: ch.id,
    amount: String(cents),
    reason: "requested_by_customer",
    "metadata[hubspot_ticket]": String(ticketId),
    "metadata[approved_by]": "Asia (box ticked on ticket)",
    "metadata[done_by]": who,
  });
  await hubspot("PATCH", `/crm/v3/objects/tickets/${ticketId}`, { properties: { refund_approved_by_asia: "false", billing_action_refund_amount: "" } }).catch(() => {});
  return say(`${email}: DONE. Refunded ${usd(r.amount)} (Stripe refund ${r.id}, status: ${r.status}) of the payment on ${longDate(ch.created)}. Approved-by-Asia box was ticked; it's been cleared for next time.`);
}

async function runBillingAction(ticketId, value, sourceId) {
  const v = (value || "").toLowerCase();
  const action = v.includes("refund") ? "refund" : v.includes("cancel") ? "cancel" : v.includes("extend") ? "extend" : null;
  const confirm = v.startsWith("confirm");
  if (!action) return;

  const ticket = await hubspot("GET", `/crm/v3/objects/tickets/${ticketId}?properties=${BILLING_ACTION_PROPS.join(",")}&associations=contacts`);
  const contactId = ticket.associations?.contacts?.results?.[0]?.id || null;
  const who = await hubspotUserName(sourceId);
  const days = Number(ticket.properties?.billing_action_days || 0);
  const pick = Math.max(1, Number(ticket.properties?.billing_action_plan_number || 1));
  const title = `Billing action: ${confirm ? "CONFIRM" : "preview"} ${{ cancel: "cancel auto-renew", extend: "extend access", refund: "refund" }[action]}`;
  const say = (body) => addNote(ticketId, contactId, `<b>${title}</b> (by ${who})<br>${body}`);
  const reset = () => hubspot("PATCH", `/crm/v3/objects/tickets/${ticketId}`, { properties: { billing_action: "" } });

  try {
    if (!contactId) return await say("This ticket has no contact, so I can't tell whose plan to change. Nothing was changed.");
    const c = await hubspot("GET", `/crm/v3/objects/contacts/${contactId}?properties=email`);
    const email = (c.properties?.email || "").trim().toLowerCase();
    if (!email) return await say("The ticket's contact has no email. Nothing was changed.");

    if (action === "refund") {
      const approved = String(ticket.properties?.refund_approved_by_asia || "").toLowerCase() === "true";
      return await runRefund({ ticketId, confirm, email, pick, amountText: ticket.properties?.billing_action_refund_amount, approved, say, who });
    }

    const m = await liveMemberForEmail(email);
    if (!m) return await say(`No Memberful or LaunchPass account found for ${email}. Nothing was changed.`);

    // Which plan: active ones first (newest first); for "extend", an ended plan can be picked too
    const subs = sortSubs(m.subscriptions).filter((s) => s.active || action === "extend").slice(0, 5);
    if (!subs.length) return await say(`${email} has no active plan. Nothing was changed.`);
    const list = subs.map((s, i) => `${i + 1}. ${subLine(s)}${s.source === "LaunchPass" ? "" : ""}`).join("<br>");
    const s = subs[pick - 1];
    if (!s) return await say(`"Billing action plan #" is ${pick}, but ${email} only has ${subs.length} plan(s):<br>${list}<br><br>Nothing was changed.`);

    const plan = planBillingAction(action, s, days);
    if (plan.error) return await say(`${email}: ${plan.error}<br><br>Nothing was changed.`);

    const subKey = subKeyOf(s);
    const multi = subs.length > 1 ? `<br><br>They have ${subs.length} plans; this is #${pick}:<br>${list}<br>To pick another, set "Billing action plan #" and preview again.` : "";

    if (!confirm) {
      pendingBillingActions.set(ticketId, { action, subKey, days, at: Date.now() });
      return await say(`${email}<br><b>Preview:</b> ${plan.text}${multi}<br><br>Nothing has changed yet. If this is right, set "Billing action" to <b>Confirm ${action === "cancel" ? "cancel auto-renew" : "extend access"}</b> within 30 minutes.`);
    }

    const p = pendingBillingActions.get(ticketId);
    if (!p || p.action !== action || p.subKey !== subKey || p.days !== days || Date.now() - p.at > 30 * 60 * 1000) {
      return await say(`No matching preview in the last 30 minutes (or the plan or days changed since). Set "Billing action" to Preview first. Nothing was changed.`);
    }
    pendingBillingActions.delete(ticketId);

    // Do it
    if (s.source === "LaunchPass") {
      const params = action === "cancel"
        ? { cancel_at_period_end: "true", "metadata[canceled_by]": `HubSpot ticket ${ticketId} (${who})` }
        : { trial_end: String(plan.newEnd), proration_behavior: "none", "metadata[trial_extended_by]": `HubSpot ticket ${ticketId} (${who})` };
      await stripeWrite(`/subscriptions/${s.stripeSubscriptionId}`, params);
    } else {
      const r = action === "cancel"
        ? await memberful(SET_AUTORENEW, { id: s.id, autorenew: false })
        : await memberful(CHANGE_EXPIRATION, { id: s.id, expiresAt: plan.newEnd });
      if (r.errors) throw new Error(`Memberful: ${r.errors[0]?.message}`);
    }

    // Read it back so the note shows what's really there now, and refresh the ticket summary
    const after = await liveMemberForEmail(email);
    const now = (after?.subscriptions || []).find((x) => subKeyOf(x) === subKey);
    await say(`${email}<br><b>DONE:</b> ${plan.text}<br><br>Now: ${now ? subLine(now) : "couldn't read it back, check it by hand"}`);
    if (after && memberIndex.ready && after.source !== "LaunchPass") {
      const idx = memberIndex.byId.get(after.id);
      if (idx) memberIndex.byId.set(after.id, { ...idx, subscriptions: after.subscriptions.filter((x) => !isExternalSub(x)) });
    }
    await summarizeTicket(ticketId).catch(() => {});
  } catch (e) {
    console.error("Billing action failed:", e);
    await say(`Something went wrong: ${String(e.message || e).slice(0, 300)}<br><br>${confirm ? "Check the plan by hand before trying again; the change may or may not have gone through." : "This was only a preview, so nothing was changed."}`).catch(() => {});
  } finally {
    await reset().catch(() => {});
  }
}

// HubSpot private app webhook: ticket.propertyChange on duplicate_cleanup
app.post("/hubspot/duplicate-cleanup", (req, res) => {
  if (!verifyHubSpot(req)) return res.status(401).json({ error: "unauthorized" });

  let events = [];
  try {
    events = JSON.parse(req.body.toString("utf-8"));
  } catch {
    return res.status(400).json({ error: "bad json" });
  }

  // Answer HubSpot right away, then do the work
  res.sendStatus(200);

  for (const e of Array.isArray(events) ? events : []) {
    // New ticket: add the member's billing summary (short wait so the contact is associated)
    if (e.subscriptionType === "ticket.creation") {
      // Merge into an existing open ticket first (same person = one ticket), then add the billing summary
      setTimeout(() => handleNewTicket(String(e.objectId)).catch((err) => console.error("New ticket handling failed:", err)), 8000);
      continue;
    }
    if (e.propertyName === "billing_action") {
      if (e.propertyValue) runBillingAction(String(e.objectId), e.propertyValue, e.sourceId).catch((err) => console.error("Billing action failed:", err));
      continue;
    }
    const mode = (e.propertyValue || "").toLowerCase();
    if (e.propertyName !== "duplicate_cleanup") continue;
    if (mode === "find by name") {
      runNameSearch(String(e.objectId)).catch((err) => console.error("Name search failed:", err));
      continue;
    }
    if (mode !== "preview" && mode !== "delete") continue; // ignores our own reset
    runCleanup(String(e.objectId), mode).catch((err) =>
      console.error("Duplicate cleanup failed:", err)
    );
  }
});

// ---------------------------------------------------------------------------
// Memberful -> HubSpot trial sync
// Every hour: reads the newest Memberful subscriptions (back ~8 days), and for
// every trial that hasn't ended yet, upserts the HubSpot contact (by email) with:
//   trial_end_date   (date, Puerto Rico calendar day the trial converts)
//   trial_plan       (plan name)
//   trial_auto_renew ("true" if still set to convert, "false" if canceled)
// Read-only on Memberful. Only writes those three HubSpot contact properties.
// ---------------------------------------------------------------------------

const TRIAL_SYNC_EVERY_MS = 60 * 60 * 1000;
const PR_OFFSET_SECONDS = 4 * 3600; // Puerto Rico is UTC-4 all year

// HubSpot date properties want midnight UTC of the calendar day
function prDateMs(unixSeconds) {
  const d = new Date((unixSeconds - PR_OFFSET_SECONDS) * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

const RECENT_SUBS = `
  query ($before: String) {
    subscriptions(last: 100, before: $before) {
      pageInfo { startCursor hasPreviousPage }
      edges { node { active autorenew createdAt trialEndAt plan { name } member { email } } }
    }
  }`;

async function fetchOpenTrials() {
  const now = Math.floor(Date.now() / 1000);
  const createdCutoff = now - 8 * 86400; // trials are 7 days, so look back 8
  const trials = [];
  let before = null;

  for (let page = 0; page < 10; page++) {
    const { data, errors } = await memberful(RECENT_SUBS, { before });
    if (errors) throw new Error(`Memberful: ${errors[0]?.message}`);
    const conn = data?.subscriptions;
    const nodes = (conn?.edges || []).map((e) => e.node);
    if (!nodes.length) break;

    for (const n of nodes) {
      const email = (n.member?.email || "").trim().toLowerCase();
      if (!n.trialEndAt || !email || email.startsWith("test@")) continue;
      if (n.trialEndAt < now - 86400) continue; // already ended
      trials.push({ ...n, email });
    }

    const oldest = Math.min(...nodes.map((n) => n.createdAt || now));
    if (!conn.pageInfo?.hasPreviousPage || oldest < createdCutoff) break;
    before = conn.pageInfo.startCursor;
  }

  // One row per email: keep the trial that ends last
  const byEmail = new Map();
  for (const t of trials) {
    const prev = byEmail.get(t.email);
    if (!prev || t.trialEndAt > prev.trialEndAt) byEmail.set(t.email, t);
  }
  return [...byEmail.values()];
}

let trialSyncRunning = false;
async function syncTrialsToHubSpot() {
  if (trialSyncRunning) return { skipped: true };
  trialSyncRunning = true;
  try {
    const trials = await fetchOpenTrials();
    let upserted = 0;
    for (let i = 0; i < trials.length; i += 100) {
      const inputs = trials.slice(i, i + 100).map((t) => ({
        idProperty: "email",
        id: t.email,
        properties: {
          email: t.email,
          trial_end_date: String(prDateMs(t.trialEndAt)),
          trial_plan: t.plan?.name || "",
          trial_auto_renew: t.active && t.autorenew ? "true" : "false",
        },
      }));
      const r = await upsertContactsBatch(inputs);
      upserted += r.written;
    }
    console.log(`Trial sync: ${upserted} trial contacts updated in HubSpot`);
    return { upserted };
  } catch (e) {
    console.error("Trial sync failed:", e);
    return { error: String(e.message || e) };
  } finally {
    trialSyncRunning = false;
  }
}

// Run shortly after startup, then every hour
setTimeout(syncTrialsToHubSpot, 15 * 1000);
setInterval(syncTrialsToHubSpot, TRIAL_SYNC_EVERY_MS);

// Optional: run it on demand with  POST /admin/sync-trials  (header x-admin-token)
app.post("/admin/sync-trials", async (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  res.json(await syncTrialsToHubSpot());
});

// ---------------------------------------------------------------------------
// Daily Stripe dispute alert -> push notification and/or email
// Every day at 9 AM Puerto Rico time, lists disputes that still need a response,
// soonest deadline first, flagging anything due within 48 hours.
// Read-only on Stripe (use a restricted key with Disputes: Read only).
// ---------------------------------------------------------------------------

const ALERT_HOUR_PR = 9;
let lastAlertDay = "";

function prNow() {
  return new Date(Date.now() - PR_OFFSET_SECONDS * 1000); // UTC fields = PR wall clock
}
function prLabel(unixSeconds) {
  const d = new Date((unixSeconds - PR_OFFSET_SECONDS) * 1000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  let h = d.getUTCHours(); const ampm = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  const m = String(d.getUTCMinutes()).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${h}:${m} ${ampm}`;
}

async function fetchOpenDisputes() {
  const open = [];
  let startingAfter = null;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: "100" });
    if (startingAfter) qs.set("starting_after", startingAfter);
    const r = await fetch(`https://api.stripe.com/v1/disputes?${qs}`, {
      headers: { Authorization: `Bearer ${process.env.STRIPE_DISPUTES_KEY}` },
    });
    const body = await r.json();
    if (!r.ok) throw new Error(`Stripe ${r.status}: ${body?.error?.message}`);
    for (const d of body.data || []) {
      if (["needs_response", "warning_needs_response"].includes(d.status) && d.evidence_details?.due_by) {
        open.push(d);
      }
    }
    if (!body.has_more || !body.data?.length) break;
    startingAfter = body.data[body.data.length - 1].id;
  }
  return open.sort((a, b) => a.evidence_details.due_by - b.evidence_details.due_by);
}

async function sendDisputeAlert() {
  const push = process.env.ALERT_NTFY_TOPIC;
  const emailHook = process.env.ALERT_EMAIL_HOOK;
  if (!process.env.STRIPE_DISPUTES_KEY || (!push && !emailHook)) {
    return { skipped: "Set STRIPE_DISPUTES_KEY plus ALERT_NTFY_TOPIC and/or ALERT_EMAIL_HOOK" };
  }
  const now = Math.floor(Date.now() / 1000);
  const open = (await fetchOpenDisputes()).filter((d) => d.evidence_details.due_by > now);
  const urgent = open.filter((d) => d.evidence_details.due_by - now <= 48 * 3600);
  const total = open.reduce((s, d) => s + d.amount, 0) / 100;

  const line = (d) => {
    const ev = d.evidence || {};
    const drafted = d.evidence_details?.has_evidence ? "draft saved" : "NO DRAFT";
    return `- ${ev.customer_name || ev.customer_email_address || "Unknown"}: $${(d.amount / 100).toFixed(2)} (${d.reason.replace(/_/g, " ")}), due ${prLabel(d.evidence_details.due_by)} [${drafted}]\n  https://dashboard.stripe.com/disputes/${d.id}`;
  };

  const title = urgent.length
    ? `${urgent.length} Stripe dispute${urgent.length > 1 ? "s" : ""} due within 48 hours`
    : `Stripe disputes: nothing due in the next 48 hours`;

  let body = `${open.length} disputes need a response ($${total.toFixed(2)} at stake).\n`;
  if (urgent.length) body += `\nDUE IN THE NEXT 48 HOURS:\n` + urgent.map(line).join("\n") + "\n";
  const upcoming = open.filter((d) => !urgent.includes(d)).slice(0, 5);
  if (upcoming.length) body += `\nCOMING UP NEXT:\n` + upcoming.map(line).join("\n") + "\n";
  body += `\nAsk Claude to "draft the disputes due next," then review and submit in Stripe before the deadline.`;

  const results = {};

  // Push notification to phone + computer (ntfy app / ntfy.sh in a browser)
  if (push) {
    const short = urgent.length
      ? urgent.map((d) => `${d.evidence?.customer_name || "Unknown"} $${(d.amount / 100).toFixed(0)}, due ${prLabel(d.evidence_details.due_by)}${d.evidence_details?.has_evidence ? "" : " (no draft)"}`).join("\n")
      : `${open.length} open, next due ${open[0] ? prLabel(open[0].evidence_details.due_by) : "n/a"}`;
    const r = await fetch(`https://ntfy.sh/${encodeURIComponent(push)}`, {
      method: "POST",
      headers: {
        Title: title,
        Priority: urgent.length ? "high" : "default",
        Tags: urgent.length ? "rotating_light" : "credit_card",
        Click: "https://dashboard.stripe.com/disputes",
      },
      body: short,
    });
    results.push = r.status;
  }

  // Batch-drafting reminder: disputes due within 5 days that still have no draft
  const needDraft = open.filter(
    (d) => d.evidence_details.due_by - now <= 5 * 86400 && !d.evidence_details?.has_evidence
  );
  if (push && needDraft.length) {
    const r = await fetch(`https://ntfy.sh/${encodeURIComponent(push)}`, {
      method: "POST",
      headers: {
        Title: `Open Claude: ${needDraft.length} dispute${needDraft.length > 1 ? "s" : ""} need drafts`,
        Priority: "high",
        Tags: "memo",
        Click: "https://claude.ai/new",
      },
      body:
        `Say "draft the next batch of disputes" in a new chat.\n` +
        needDraft.slice(0, 8).map((d) => `${d.evidence?.customer_name || "Unknown"}, due ${prLabel(d.evidence_details.due_by)}`).join("\n"),
    });
    results.draft_reminder = r.status;
  }

  // Email (Zapier Catch Hook -> Gmail "Send Email")
  if (emailHook) {
    const r = await fetch(emailHook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subject: title, text: body, urgent_count: urgent.length, open_count: open.length }),
    });
    results.email = r.status;
  }

  console.log(`Dispute alert sent: ${open.length} open, ${urgent.length} urgent`, results);
  return { open: open.length, urgent: urgent.length, ...results };
}

// Check every 10 minutes; send once per day at 9 AM Puerto Rico time
setInterval(async () => {
  const pr = prNow();
  const day = pr.toISOString().slice(0, 10);
  if (pr.getUTCHours() === ALERT_HOUR_PR && lastAlertDay !== day) {
    lastAlertDay = day;
    try { await sendDisputeAlert(); } catch (e) { console.error("Dispute alert failed:", e); }
  }
}, 10 * 60 * 1000);

// Optional: send it right now with  POST /admin/dispute-alert  (header x-admin-token)
app.post("/admin/dispute-alert", async (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  try { res.json(await sendDisputeAlert()); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ---------------------------------------------------------------------------
// Chargeback auto-cancel: stop billing a member as soon as they open a chargeback
//
// Every 15 minutes, looks for Stripe disputes opened since the last check. For each
// one it finds the member by the email on the disputed payment and turns OFF
// auto-renew on every active plan that would charge them again (Memberful
// subscriptionSetAutoRenew(false); LaunchPass plans: Stripe cancel_at_period_end).
// They keep access until the end of what they already paid for. Nothing is
// refunded, no access is removed, and the dispute itself is never touched.
// A note goes on the member's HubSpot contact so agents can see why.
//
// DISPUTE_CANCEL_MODE: "dry" (default) only reports what it would do,
//   "live" makes the change, "off" disables it.
// Uses STRIPE_DISPUTES_KEY (Disputes: Read) to list disputes and STRIPE_WRITE_KEY
// (Charges + Customers read, Subscriptions write) to read the payment's email.
// First run starts from "now", so older disputes are never swept up.
// See what it did or would do:  GET /admin/dispute-autocancel  (header x-admin-token)
// Run a check now:              POST /admin/dispute-autocancel (header x-admin-token)
//   optional ?since=<unix seconds> (dry mode only) to preview past disputes
// ---------------------------------------------------------------------------

const DAC_INTERVAL_MS = 15 * 60 * 1000;
const dac = { started: 0, since: 0, handled: [], log: [], running: false, loaded: null, lastRun: null };
const dacMode = () => (process.env.DISPUTE_CANCEL_MODE || "dry").toLowerCase();

// Dry and live keep separate records, so disputes seen during a dry run still get
// handled once it's switched to live (live picks up from when the dry run started)
async function dacLoad() {
  const mode = dacMode();
  if (dac.loaded === mode) return;
  await stateReady;
  Object.assign(dac, { started: 0, since: 0, handled: [], log: [] });
  if (db) {
    try {
      const row = await loadState(`dispute_autocancel_${mode}`);
      if (row?.value) Object.assign(dac, { started: row.value.started || 0, since: row.value.since || 0, handled: row.value.handled || [], log: row.value.log || [] });
      if (!dac.since && mode === "live") {
        const dry = await loadState("dispute_autocancel_dry");
        if (dry?.value?.started) dac.since = dry.value.started;
      }
    } catch (e) { console.error("Chargeback auto-cancel: couldn't load saved state:", String(e.message || e).slice(0, 200)); }
  }
  if (!dac.since) dac.since = Math.floor(Date.now() / 1000); // start from now, never sweep up old disputes
  if (!dac.started) dac.started = dac.since;
  dac.loaded = mode;
}
async function dacSave() {
  dac.handled = dac.handled.slice(-1000);
  dac.log = dac.log.slice(-200);
  await saveState(`dispute_autocancel_${dac.loaded}`, { started: dac.started, since: dac.since, handled: dac.handled, log: dac.log });
}

async function disputesCreatedSince(since) {
  const out = [];
  let startingAfter = null;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: "100", "created[gte]": String(since) });
    if (startingAfter) qs.set("starting_after", startingAfter);
    const body = await stripeGet(`/disputes?${qs}`, process.env.STRIPE_DISPUTES_KEY);
    out.push(...(body.data || []));
    if (!body.has_more || !body.data?.length) break;
    startingAfter = body.data[body.data.length - 1].id;
  }
  return out.sort((a, b) => a.created - b.created);
}

// The email the disputed payment belongs to
async function disputeEmail(d) {
  const key = process.env.STRIPE_WRITE_KEY;
  const chargeId = typeof d.charge === "string" ? d.charge : d.charge?.id;
  let ch = null;
  if (chargeId && key) { try { ch = await stripeGet(`/charges/${chargeId}`, key); } catch (e) { console.error(`Chargeback auto-cancel: couldn't read charge for ${d.id}:`, String(e.message || e).slice(0, 200)); } }
  let email = ch?.billing_details?.email || ch?.receipt_email || null;
  if (!email && ch?.customer && key) {
    try { email = (await stripeGet(`/customers/${ch.customer}`, key))?.email || null; } catch {}
  }
  if (!email) email = d.evidence?.customer_email_address || null;
  return { email: email ? String(email).trim().toLowerCase() : null, charge: ch };
}

async function contactIdForEmail(email) {
  const r = await hubspot("POST", "/crm/v3/objects/contacts/search", {
    filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }],
    properties: ["email"], limit: 1,
  });
  return r.results?.[0]?.id || null;
}

async function handleNewDispute(d, mode) {
  const entry = {
    dispute: d.id, opened: d.created, amount: usd(d.amount), reason: (d.reason || "").replace(/_/g, " "),
    mode, email: null, plans: [], skipped: [], error: null,
  };
  try {
    const { email, charge } = await disputeEmail(d);
    entry.email = email;
    entry.paidFor = charge?.description || null;
    if (!email) { entry.error = "no email on the disputed payment"; return entry; }
    const m = await liveMemberForEmail(email);
    if (!m) { entry.error = "no Memberful or LaunchPass member with this email"; return entry; }
    for (const s of m.subscriptions || []) {
      const label = `${s.plan?.name || "plan"}${planPrice(s.plan) ? ` (${planPrice(s.plan)})` : ""}${s.source ? ` [${s.source}]` : ""}`;
      if (!s.active) continue;
      if (!s.autorenew) { entry.skipped.push(`${label}: auto-renew already off`); continue; }
      if (s.source === "Whop") { entry.skipped.push(`${label}: Whop plan, cancel it in Whop`); continue; }
      if (s.source === "LaunchPass" && !process.env.STRIPE_WRITE_KEY) { entry.skipped.push(`${label}: LaunchPass, STRIPE_WRITE_KEY not set`); continue; }
      if (mode === "live") {
        if (s.source === "LaunchPass") {
          await stripeWrite(`/subscriptions/${s.stripeSubscriptionId}`, { cancel_at_period_end: "true", "metadata[canceled_by]": `Chargeback auto-cancel (${d.id})` });
        } else {
          const r = await memberful(SET_AUTORENEW, { id: s.id, autorenew: false });
          if (r.errors) throw new Error(`Memberful: ${r.errors[0]?.message}`);
        }
      }
      entry.plans.push(label);
    }
    if (mode === "live" && entry.plans.length && process.env.HUBSPOT_TOKEN) {
      try {
        const contactId = await contactIdForEmail(email);
        if (contactId) {
          await hubspot("POST", "/crm/v3/objects/notes", {
            properties: {
              hs_timestamp: new Date().toISOString(),
              hs_note_body: `<b>Chargeback opened</b> for ${entry.amount} (${entry.reason}) on ${longDate(d.created)}.<br>Auto-renew was turned OFF automatically so they aren't charged again: ${entry.plans.join("; ")}.<br>They keep access until the end of what they paid for. Nothing was refunded. Don't refund the disputed payment (the bank already took it back).`,
            },
            associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] }],
          });
          entry.hubspotNote = true;
        }
      } catch (e) { entry.noteError = String(e.message || e).slice(0, 200); }
    }
  } catch (e) {
    entry.error = String(e.message || e).slice(0, 300);
  }
  return entry;
}

async function runDisputeAutoCancel({ since } = {}) {
  const mode = dacMode();
  if (mode === "off") return { mode, skipped: "DISPUTE_CANCEL_MODE is off" };
  if (!process.env.STRIPE_DISPUTES_KEY) return { mode, skipped: "Set STRIPE_DISPUTES_KEY" };
  if (dac.running) return { mode, skipped: "already running" };
  dac.running = true;
  try {
    await dacLoad();
    const preview = since != null && mode === "dry"; // a look back at past disputes, changes nothing and isn't remembered
    const from = preview ? Number(since) : dac.since;
    const startedAt = Math.floor(Date.now() / 1000);
    const disputes = (await disputesCreatedSince(from)).filter((d) => preview || !dac.handled.includes(d.id));
    const results = [];
    const permanent = (e) => !e || e === "no email on the disputed payment" || /^no Memberful/.test(e);
    for (const d of disputes) {
      const entry = await handleNewDispute(d, mode);
      results.push(entry);
      if (!preview && permanent(entry.error)) dac.handled.push(d.id);
      if (!preview) dac.log.push(entry);
    }
    if (!preview) {
      // Move the window forward, but keep the start of any dispute that errored so it's tried again
      const retry = results.filter((r) => !permanent(r.error));
      dac.since = retry.length ? Math.min(...retry.map((r) => r.opened)) : Math.max(dac.since, startedAt - 600);
      await dacSave();
    }
    const changed = results.filter((r) => r.plans.length);
    if (changed.length) console.log(`Chargeback auto-cancel (${mode}): ${changed.length} member(s)`, JSON.stringify(changed));
    // Push only for real changes, so dry runs stay quiet
    if (mode === "live" && changed.length && process.env.ALERT_NTFY_TOPIC) {
      await fetch(`https://ntfy.sh/${encodeURIComponent(process.env.ALERT_NTFY_TOPIC)}`, {
        method: "POST",
        headers: { Title: `Chargeback: auto-renew turned off for ${changed.length} member${changed.length > 1 ? "s" : ""}`, Tags: "credit_card" },
        body: changed.map((r) => `${r.email}: ${r.amount} (${r.reason}) - ${r.plans.join("; ")}`).join("\n"),
      }).catch(() => {});
    }
    dac.lastRun = { at: startedAt, mode, checked: disputes.length, changed: changed.length };
    return { mode, preview, checked: disputes.length, results };
  } finally {
    dac.running = false;
  }
}

setInterval(() => { runDisputeAutoCancel().catch((e) => console.error("Chargeback auto-cancel failed:", e)); }, DAC_INTERVAL_MS);
setTimeout(() => { runDisputeAutoCancel().catch((e) => console.error("Chargeback auto-cancel failed:", e)); }, 60 * 1000);

app.get("/admin/dispute-autocancel", async (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: "unauthorized" });
  await dacLoad().catch(() => {});
  res.json({ mode: dacMode(), since: dac.since, lastRun: dac.lastRun, recent: dac.log.slice(-50) });
});
app.post("/admin/dispute-autocancel", async (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) return res.status(401).json({ error: "unauthorized" });
  try { res.json(await runDisputeAutoCancel({ since: req.query?.since })); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ---------------------------------------------------------------------------
// One-time backlog cleanup for tickets stuck with "HD Support AI"
// For each open ticket the Customer Agent escalated (owner = HD Support AI,
// created before a cutoff): reply in the original email thread from a human
// teammate, then close the ticket. If a human already replied last, it just
// closes the ticket without emailing. Tickets with no email thread are skipped
// and left open.
//
//   POST /admin/backlog-reply   header x-admin-token
//   {"mode":"dry"}                          -> count + preview of the first 5
//   {"mode":"one","ticketId":"123"}         -> email + close just that ticket
//   {"mode":"all"}                          -> run all (in the background)
//   GET  /admin/backlog-reply/status        -> progress
// Needs the private app scopes conversations.read + conversations.write + tickets.
// ---------------------------------------------------------------------------

const BACKLOG = {
  aiOwnerId: process.env.BACKLOG_AI_OWNER_ID || "86933385",       // HD Support AI
  senderOwnerId: process.env.BACKLOG_SENDER_OWNER_ID || "86840305", // Asia Varner (shows as sender)
  cutoff: process.env.BACKLOG_CUTOFF || "2026-09-20T00:00:00Z",
  closedStage: process.env.BACKLOG_CLOSED_STAGE || "4",
};
const backlogRun = { running: false, total: 0, done: 0, emailed: 0, closedOnly: 0, skipped: 0, failed: 0, errors: [], startedAt: null, finishedAt: null };

function backlogText(firstName) {
  const hi = firstName ? `Hi ${firstName},` : "Hi there,";
  const text =
    `${hi}\n\nWe're so sorry we didn't get back to you on this. If you still need help, just reply to this email ` +
    `and a member of our team will jump in. If it's already sorted, no action needed.\n\n— Honey Drip Network Support`;
  const rich = text.split("\n\n").map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`).join("");
  return { text, rich };
}

async function findBacklogTickets(limitAll = true) {
  const out = [];
  let after;
  do {
    const body = {
      filterGroups: [{ filters: [
        { propertyName: "createdate", operator: "LT", value: BACKLOG.cutoff },
        { propertyName: "hs_customer_agent_ticket_status", operator: "EQ", value: "ESCALATED" },
        { propertyName: "hubspot_owner_id", operator: "EQ", value: BACKLOG.aiOwnerId },
        { propertyName: "hs_pipeline_stage", operator: "NEQ", value: BACKLOG.closedStage },
      ] }],
      sorts: [{ propertyName: "createdate", direction: "ASCENDING" }],
      properties: ["subject", "hs_conversations_originating_thread_id"],
      limit: 100,
      ...(after ? { after } : {}),
    };
    const r = await hubspot("POST", "/crm/v3/objects/tickets/search", body);
    out.push(...(r.results || []));
    after = r.paging?.next?.after;
    if (!limitAll) break;
    await new Promise((res) => setTimeout(res, 300));
  } while (after);
  return out;
}

let senderUserIdCache = null;
async function senderActorId() {
  if (!senderUserIdCache) {
    const o = await hubspot("GET", `/crm/v3/owners/${BACKLOG.senderOwnerId}`);
    if (!o.userId) throw new Error("Sender owner has no HubSpot user id");
    senderUserIdCache = `A-${o.userId}`;
  }
  return senderUserIdCache;
}

// Work out what to send for one ticket, without sending anything
async function planTicket(ticket) {
  const threadId = ticket.properties?.hs_conversations_originating_thread_id;
  if (!threadId) return { action: "skip", reason: "no email thread" };
  const thread = await hubspot("GET", `/conversations/v3/conversations/threads/${threadId}`);
  const msgs = (await hubspot("GET", `/conversations/v3/conversations/threads/${threadId}/messages?limit=100`)).results || [];
  const real = msgs.filter((m) => m.type === "MESSAGE").sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  if (!real.length) return { action: "skip", reason: "no messages in thread" };
  const last = real[real.length - 1];
  const lastIncoming = [...real].reverse().find((m) => m.direction === "INCOMING");
  if (!lastIncoming) return { action: "skip", reason: "no message from the member" };

  // A human teammate already answered last -> just close it
  const humanAnsweredLast = last.direction === "OUTGOING" && (last.senders || []).some((x) => String(x.actorId || "").startsWith("A-"));
  if (humanAnsweredLast) return { action: "close", reason: "a teammate already replied", threadId };

  const from = (lastIncoming.senders || []).find((x) => x.deliveryIdentifier?.value);
  if (!from) return { action: "skip", reason: "no sender email on the thread" };

  // Only email people who have (or had) a Memberful account; vendors and spam just get closed
  const toEmail = String(from.deliveryIdentifier.value).trim().toLowerCase();
  if (process.env.BACKLOG_REQUIRE_MEMBER !== "false") {
    const { data } = await memberful(`query ($email: String!) { memberByEmail(email: $email) { id } }`, { email: toEmail });
    if (!data?.memberByEmail) return { action: "close", reason: "sender isn't a Memberful member (likely vendor or spam)", threadId, to: toEmail };
  }

  let firstName = "";
  if (thread.associatedContactId) {
    try {
      const c = await hubspot("GET", `/crm/v3/objects/contacts/${thread.associatedContactId}?properties=firstname`);
      firstName = (c.properties?.firstname || "").trim().split(/\s+/)[0] || "";
    } catch {}
  }
  // Drop names that aren't really names ("Home", "Info", "user123")
  if (/\d/.test(firstName) || /^(home|info|admin|support|hello|contact|user|test|me|my|the|mr|mrs|ms)$/i.test(firstName) || firstName.length < 2) firstName = "";
  else firstName = firstName.charAt(0).toUpperCase() + firstName.slice(1);
  const subj = lastIncoming.subject || ticket.properties?.subject || "Your support request";
  return {
    action: "email",
    threadId,
    to: from.deliveryIdentifier.value,
    firstName,
    payload: {
      type: "MESSAGE",
      channelId: lastIncoming.channelId,
      channelAccountId: lastIncoming.channelAccountId,
      subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`,
      recipients: [{ actorId: from.actorId, deliveryIdentifier: from.deliveryIdentifier, recipientField: "TO" }],
    },
  };
}

async function processTicket(ticket) {
  const plan = await planTicket(ticket);
  if (plan.action === "skip") return plan;
  if (plan.action === "email") {
    const { text, rich } = backlogText(plan.firstName);
    await hubspot("POST", `/conversations/v3/conversations/threads/${plan.threadId}/messages`, {
      ...plan.payload, text, richText: rich, senderActorId: await senderActorId(),
    });
  }
  await hubspot("PATCH", `/crm/v3/objects/tickets/${ticket.id}`, { properties: { hs_pipeline_stage: BACKLOG.closedStage } });
  return plan;
}

async function runBacklogAll() {
  Object.assign(backlogRun, { running: true, total: 0, done: 0, emailed: 0, closedOnly: 0, skipped: 0, failed: 0, errors: [], startedAt: new Date().toISOString(), finishedAt: null });
  try {
    const tickets = await findBacklogTickets(true);
    backlogRun.total = tickets.length;
    for (const t of tickets) {
      try {
        const r = await processTicket(t);
        if (r.action === "email") backlogRun.emailed++;
        else if (r.action === "close") { backlogRun.closedOnly++; if (r.reason?.startsWith("sender isn't")) backlogRun.notMembers = (backlogRun.notMembers || 0) + 1; }
        else backlogRun.skipped++;
      } catch (e) {
        backlogRun.failed++;
        if (backlogRun.errors.length < 20) backlogRun.errors.push(`${t.id}: ${String(e.message || e).slice(0, 200)}`);
      }
      backlogRun.done++;
      await new Promise((res) => setTimeout(res, 1200)); // stay well under HubSpot rate limits
    }
  } catch (e) {
    backlogRun.errors.push(`search: ${String(e.message || e).slice(0, 200)}`);
  } finally {
    backlogRun.running = false;
    backlogRun.finishedAt = new Date().toISOString();
    console.log("Backlog reply finished:", JSON.stringify(backlogRun));
  }
}

function adminOk(req) {
  return process.env.ADMIN_TOKEN && req.headers["x-admin-token"] === process.env.ADMIN_TOKEN;
}

app.post("/admin/backlog-reply", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  req.body = body;
  const mode = body.mode;
  try {
    if (mode === "dry") {
      const tickets = await findBacklogTickets(true);
      const preview = [];
      for (const t of tickets.slice(0, 5)) {
        const p = await planTicket(t).catch((e) => ({ action: "error", reason: String(e.message || e).slice(0, 200) }));
        preview.push({ ticketId: t.id, action: p.action, reason: p.reason, to: p.to, firstName: p.firstName, subject: p.payload?.subject });
      }
      return res.json({ total: tickets.length, preview, message: backlogText("{first name}").text });
    }
    if (mode === "one") {
      if (!req.body?.ticketId) return res.status(400).json({ error: "ticketId required" });
      const t = await hubspot("GET", `/crm/v3/objects/tickets/${req.body.ticketId}?properties=subject,hs_conversations_originating_thread_id`);
      const r = await processTicket(t);
      return res.json({ ticketId: t.id, action: r.action, reason: r.reason, to: r.to });
    }
    if (mode === "all") {
      if (backlogRun.running) return res.status(409).json({ error: "already running", ...backlogRun });
      runBacklogAll();
      return res.json({ started: true, check: "GET /admin/backlog-reply/status" });
    }
    res.status(400).json({ error: 'mode must be "dry", "one" or "all"' });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get("/admin/discord-usernames/status", (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  res.json({ running: !!discordNames.running, mode: discordNames.mode, lastRun: discordNames.lastRun, linkedMembersWithUsername: discordNames.lastCount, cached: discordNames.byId.size, error: discordNames.error });
});

app.get("/admin/backlog-reply/status", (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  res.json(backlogRun);
});

// ---------------------------------------------------------------------------
// Auto-merge duplicate tickets (one person = one open ticket = one agent)
//
// When a new ticket is created for a contact who already has an open ticket,
// the new ticket is merged into the existing one and the existing owner is
// kept. An hourly sweep catches anything the webhook missed.
//
// Which ticket is kept:
//   1. one a teammate owns AND has already replied on
//   2. otherwise one a teammate owns
//   3. otherwise the oldest (e.g. both are with HD Support AI)
//   ties go to the oldest ticket.
//
// Env (optional):
//   AUTO_MERGE_TICKETS=off     turns all of this off
//   NON_HUMAN_OWNER_IDS        owners that aren't a person
//                              (default: HD Support AI, Honey Drip Support)
//
// Manual:  POST /admin/merge-duplicates  header x-admin-token
//   {"mode":"dry"}  -> list who has duplicates and what would be kept
//   {"mode":"run"}  -> merge them now
// ---------------------------------------------------------------------------

const MERGE = {
  enabled: process.env.AUTO_MERGE_TICKETS !== "off",
  closedStage: "4",
  waitingOnUsStage: "3",
  nonHumanOwners: (process.env.NON_HUMAN_OWNER_IDS || "86933385,86799246")
    .split(",").map((x) => x.trim()).filter(Boolean),
};

const TICKET_PROPS = [
  "subject", "hubspot_owner_id", "hs_pipeline", "hs_pipeline_stage",
  "createdate", "hs_first_agent_message_sent_by",
];

// One merge at a time per contact, so two tickets created seconds apart
// (Adrian sent the form 3 times) can't try to merge into each other
const mergeLocks = new Map();
function withContactLock(contactId, fn) {
  const prev = mergeLocks.get(contactId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  mergeLocks.set(contactId, next);
  next.finally(() => { if (mergeLocks.get(contactId) === next) mergeLocks.delete(contactId); }).catch(() => {});
  return next;
}

const isHumanOwner = (ownerId) => !!ownerId && !MERGE.nonHumanOwners.includes(String(ownerId));

async function openTicketsForContact(contactId) {
  const a = await hubspot("GET", `/crm/v4/objects/contacts/${contactId}/associations/tickets?limit=100`);
  const ids = [...new Set((a.results || []).map((r) => String(r.toObjectId)))];
  if (!ids.length) return [];
  const r = await hubspot("POST", "/crm/v3/objects/tickets/batch/read", {
    properties: TICKET_PROPS,
    inputs: ids.map((id) => ({ id })),
  });
  return (r.results || []).filter((t) => t.properties?.hs_pipeline_stage !== MERGE.closedStage);
}

function pickPrimary(tickets) {
  const rank = (t) => {
    const p = t.properties || {};
    const human = isHumanOwner(p.hubspot_owner_id);
    const humanReplied = human && isHumanOwner(p.hs_first_agent_message_sent_by);
    return humanReplied ? 0 : human ? 1 : 2;
  };
  return [...tickets].sort(
    (a, b) => rank(a) - rank(b) || new Date(a.properties.createdate) - new Date(b.properties.createdate)
  )[0];
}

function ticketLabel(t) {
  const p = t.properties || {};
  const when = p.createdate ? new Date(p.createdate).toLocaleString("en-US", { timeZone: "America/Puerto_Rico", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "?";
  return `#${t.id} "${p.subject || "no subject"}" (created ${when})`;
}

// Merge `dupes` into `primary`, then put the kept owner back (HubSpot's merge
// can switch the owner to the duplicate's owner) and leave a note on the ticket.
async function mergeInto(primary, dupes, { contactId, memberWroteAgain }) {
  const owner = primary.properties?.hubspot_owner_id || "";
  let keepId = String(primary.id);
  const merged = [];
  const failed = [];

  for (const d of dupes) {
    if (String(d.id) === keepId) continue;
    if (d.properties?.hs_pipeline !== primary.properties?.hs_pipeline) {
      failed.push(`${ticketLabel(d)}: different pipeline, left as is`);
      continue;
    }
    try {
      const r = await hubspot("POST", "/crm/v3/objects/tickets/merge", {
        primaryObjectId: keepId,
        objectIdToMerge: String(d.id),
      });
      keepId = String(r.id || keepId); // HubSpot gives the merged ticket a new id
      merged.push(d);
    } catch (e) {
      failed.push(`${ticketLabel(d)}: merge failed (${String(e.message || e).slice(0, 150)})`);
    }
    await new Promise((res) => setTimeout(res, 300));
  }
  if (!merged.length) {
    if (failed.length) console.error("Auto-merge failed:", failed.join(" | "));
    return null;
  }

  const props = {};
  if (owner) props.hubspot_owner_id = owner;
  // The member just wrote in again, so a teammate's ticket should show as "Waiting on us"
  if (memberWroteAgain && isHumanOwner(owner)) props.hs_pipeline_stage = MERGE.waitingOnUsStage;
  if (Object.keys(props).length) {
    await hubspot("PATCH", `/crm/v3/objects/tickets/${keepId}`, { properties: props });
  }

  await addNote(
    keepId,
    contactId,
    `<b>Duplicate tickets merged</b><br>This member had more than one open ticket, so they were merged into this one and it stays with its current owner.<br><br>` +
      `Kept: ${ticketLabel(primary)}<br>Merged in:<br>${merged.map((d) => `&nbsp;&nbsp;• ${ticketLabel(d)}`).join("<br>")}` +
      (failed.length ? `<br><br>Not merged:<br>${failed.map((f) => `&nbsp;&nbsp;• ${f}`).join("<br>")}` : "")
  ).catch((e) => console.error("Merge note failed:", String(e.message || e).slice(0, 200)));

  console.log(`Auto-merge: contact ${contactId}, kept ${primary.id} -> ${keepId}, merged ${merged.map((d) => d.id).join(", ")}`);
  return keepId;
}

// Called for every new ticket. Returns the id to use afterwards (new id if merged).
async function mergeNewTicket(ticketId) {
  const t = await hubspot(
    "GET",
    `/crm/v3/objects/tickets/${ticketId}?properties=${TICKET_PROPS.join(",")}&associations=contacts`
  );
  const contactId = t.associations?.contacts?.results?.[0]?.id;
  if (!contactId) return null;

  return withContactLock(String(contactId), async () => {
    const open = await openTicketsForContact(contactId);
    const fresh = open.find((x) => String(x.id) === String(ticketId));
    if (!fresh) return null; // already merged or closed
    const existing = open.filter((x) => String(x.id) !== String(ticketId));
    if (!existing.length) return null; // first open ticket for this person
    const primary = pickPrimary(existing); // never the brand-new ticket
    const dupes = [...existing.filter((x) => x.id !== primary.id), fresh];
    return mergeInto(primary, dupes, { contactId, memberWroteAgain: true });
  });
}

// New-ticket webhook: merge first, then write the billing summary on whatever ticket survives
async function handleNewTicket(ticketId) {
  let id = ticketId;
  if (MERGE.enabled) {
    try {
      id = (await mergeNewTicket(ticketId)) || ticketId;
    } catch (e) {
      console.error("Auto-merge on new ticket failed:", String(e.message || e).slice(0, 300));
    }
  }
  await summarizeTicket(String(id));
}

// Hourly sweep (and manual dry run): every contact with 2+ open tickets
async function sweepDuplicateTickets({ dry = false } = {}) {
  const tickets = [];
  let after;
  for (let page = 0; page < 20; page++) {
    const r = await hubspot("POST", "/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [{ propertyName: "hs_pipeline_stage", operator: "NEQ", value: MERGE.closedStage }] }],
      properties: TICKET_PROPS,
      limit: 100,
      ...(after ? { after } : {}),
    });
    tickets.push(...(r.results || []));
    after = r.paging?.next?.after;
    if (!after) break;
    await new Promise((res) => setTimeout(res, 300));
  }

  const byContact = new Map();
  const byId = new Map(tickets.map((t) => [String(t.id), t]));
  for (let i = 0; i < tickets.length; i += 100) {
    const r = await hubspot("POST", "/crm/v4/associations/tickets/contacts/batch/read", {
      inputs: tickets.slice(i, i + 100).map((t) => ({ id: String(t.id) })),
    });
    for (const row of r.results || []) {
      const c = row.to?.[0]?.toObjectId;
      if (!c) continue;
      const key = String(c);
      if (!byContact.has(key)) byContact.set(key, []);
      byContact.get(key).push(byId.get(String(row.from?.id)));
    }
  }

  const groups = [...byContact].filter(([, ts]) => ts.filter(Boolean).length > 1);
  const report = [];
  for (const [contactId, ts] of groups) {
    const primary = pickPrimary(ts.filter(Boolean));
    if (dry) {
      report.push({ contactId, keep: ticketLabel(primary), merge: ts.filter((t) => t && t.id !== primary.id).map(ticketLabel) });
      continue;
    }
    const keptId = await withContactLock(contactId, async () => {
      const open = await openTicketsForContact(contactId); // re-read in case the webhook already merged
      if (open.length < 2) return null;
      const p = pickPrimary(open);
      return mergeInto(p, open.filter((x) => x.id !== p.id), { contactId, memberWroteAgain: false });
    }).catch((e) => { console.error("Sweep merge failed for contact", contactId, String(e.message || e).slice(0, 200)); return null; });
    report.push({ contactId, keptId });
  }
  console.log(`Duplicate ticket sweep${dry ? " (dry run)" : ""}: ${tickets.length} open tickets, ${groups.length} people with duplicates`);
  return { openTickets: tickets.length, peopleWithDuplicates: groups.length, report };
}

app.post("/admin/merge-duplicates", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  if (body.mode !== "dry" && body.mode !== "run") return res.status(400).json({ error: 'mode must be "dry" or "run"' });
  try {
    res.json(await sweepDuplicateTickets({ dry: body.mode === "dry" }));
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------------------------------------------------------------------------
// Memberful -> SlickText "active members" list (hourly, after the member index refresh)
// Members with an active subscription (incl. trials and cancelled-but-still-has-access)
// and a US phone number are added to the list; members whose access ended in the last
// 120 days are removed from it. Contacts who texted STOP are never re-subscribed or added.
//
// Env: SLICKTEXT_API_KEY (required), SLICKTEXT_SYNC_MODE = "dry" (default: log only) or "live",
//      optional SLICKTEXT_BRAND_ID (29910), SLICKTEXT_ACTIVE_LIST_ID (119268), SLICKTEXT_API_BASE.
// Run on demand: POST /admin/slicktext-sync  (header x-admin-token, body {"mode":"dry"|"live"})
// ---------------------------------------------------------------------------

const ST = {
  base: (process.env.SLICKTEXT_API_BASE || "https://dev.slicktext.com/v1").replace(/\/$/, ""),
  brand: process.env.SLICKTEXT_BRAND_ID || "29910",
  list: Number(process.env.SLICKTEXT_ACTIVE_LIST_ID || 119268),
};
const stState = {
  running: false,
  contactByPhone: new Map(), // +1XXXXXXXXXX -> { id, optIn }
  onList: new Set(),         // phones this process has confirmed on the list
  offList: new Set(),        // phones this process has confirmed removed
  cancelOn: new Set(),       // phones confirmed on the "Recently cancelled" list
  cancelOff: new Set(),      // phones confirmed off it
  cancelListId: Number(process.env.SLICKTEXT_CANCELLED_LIST_ID || 0) || null,
  lastCancel: null,
  last: null,
  listLoaded: false,         // active list members loaded from SlickText since this process started
  cancelLoaded: false,
  activity: null,            // last outbound-message / workflow check
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toE164US(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 10 && !/^[01]/.test(d)) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1") && !/^[01]/.test(d.slice(1))) return `+${d}`;
  return null;
}

async function slick(method, path, body, retry = true) {
  const r = await fetch(`${ST.base}/brands/${ST.brand}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.SLICKTEXT_API_KEY}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (r.status === 429 && retry) {
    await sleep(Number(r.headers.get("retry-after") || 2) * 1000);
    return slick(method, path, body, false);
  }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) {
    const e = new Error(`SlickText ${method} ${path} -> ${r.status}: ${text.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  return json;
}

const asList = (j) => (Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : j ? [j] : []);

async function findContact(phone) {
  if (stState.contactByPhone.has(phone)) return stState.contactByPhone.get(phone);
  const rows = asList(await slick("GET", `/contacts?mobile_number=${encodeURIComponent(phone)}`));
  const hit = rows.find((c) => c?.mobile_number === phone);
  const out = hit ? { id: hit.contact_id, optIn: hit.opt_in_status } : null;
  if (out) stState.contactByPhone.set(phone, out);
  return out;
}

async function createContact(phone, m) {
  const [first, ...rest] = String(m.fullName || "").trim().split(/\s+/);
  const created = await slick("POST", "/contacts", {
    mobile_number: phone,
    first_name: first || undefined,
    last_name: rest.join(" ") || undefined,
    email: (m.email || "").trim().toLowerCase() || undefined,
    opt_in_status: "subscribed",
  });
  const c = asList(created)[0];
  const out = { id: c?.contact_id, optIn: c?.opt_in_status || "subscribed" };
  if (out.id) stState.contactByPhone.set(phone, out);
  return out;
}

async function listChange(method, contactIds, listId = ST.list) {
  for (let i = 0; i < contactIds.length; i += 100) {
    // SlickText v2 wants one entry per contact: [{ contact_id, lists: [...] }]
    await slick(method, "/lists/contacts", contactIds.slice(i, i + 100).map((id) => ({ contact_id: id, lists: [listId] })));
    await sleep(300);
  }
}

// Load who's already on a list, so a restart doesn't re-add everyone (each restart used to
// wipe the in-memory onList set and send ~16k contacts through the add loop again).
async function loadListMembers(listId, intoSet) {
  let offset = 0, total = 0;
  for (let page = 0; page < 400; page++) {
    const j = await slick("GET", `/lists/${listId}/contacts?limit=250&offset=${offset}`);
    const rows = asList(j);
    for (const c of rows) {
      const phone = c?.mobile_number;
      if (!phone) continue;
      intoSet.add(phone);
      if (c.contact_id && !stState.contactByPhone.has(phone)) stState.contactByPhone.set(phone, { id: c.contact_id, optIn: c.opt_in_status });
      total++;
    }
    if (rows.length < 250 || j?.pagingData?.hasMore === false) break;
    offset += 250;
    await sleep(200);
  }
  return total;
}

// Hourly read-only check: outbound texts in the last 24h (by source) and active workflows,
// logged so we can see if anything is texting members. Logs counts and names only.
async function checkSlickTextActivity() {
  const out = { at: new Date().toISOString(), outbound24h: 0, bySource: {}, sampleCreated: null, workflows: [], errors: [] };
  const since = Date.now() - 24 * 3600 * 1000;
  try {
    let offset = 0;
    for (let page = 0; page < 8; page++) {
      const rows = asList(await slick("GET", `/messages?limit=250&offset=${offset}`));
      let older = 0;
      for (const m of rows) {
        const t = Date.parse(m?.created || "");
        if (!Number.isFinite(t) || t < since) { older++; continue; }
        if (String(m?.direction || "").toLowerCase().startsWith("out")) {
          out.outbound24h++;
          const k = `${m?.source || "unknown"}${m?._source_id ? `#${m._source_id}` : ""}`;
          out.bySource[k] = (out.bySource[k] || 0) + 1;
          if (!out.sampleCreated || m.created > out.sampleCreated) out.sampleCreated = m.created;
        }
      }
      if (rows.length < 250 || older === rows.length) break;
      offset += 250;
      await sleep(200);
    }
  } catch (e) { out.errors.push(`messages: ${String(e.message || e).slice(0, 200)}`); }
  try {
    const wf = asList(await slick("GET", "/workflows?limit=250"));
    out.workflows = wf.filter((w) => w?.active).map((w) => ({ id: w.workflow_id, name: w.name, entry: w.entry_rule }));
  } catch (e) { out.errors.push(`workflows: ${String(e.message || e).slice(0, 200)}`); }
  stState.activity = out;
  console.log("SlickText activity:", JSON.stringify(out));
  return out;
}

// ---- "Recently cancelled" list: members whose access ended in the last 90 days ----
const CANCEL_LIST_NAME = process.env.SLICKTEXT_CANCELLED_LIST_NAME || "Recently cancelled";
const listIdOf = (l) => Number(l?.contact_list_id ?? l?.list_id ?? l?.id ?? 0) || null;
async function ensureCancelledList() {
  if (stState.cancelListId) return stState.cancelListId;
  const lists = asList(await slick("GET", "/lists?limit=250"));
  const hit = lists.find((l) => String(l?.name || "").trim().toLowerCase() === CANCEL_LIST_NAME.toLowerCase());
  if (hit && listIdOf(hit)) return (stState.cancelListId = listIdOf(hit));
  const created = asList(await slick("POST", "/lists", { name: CANCEL_LIST_NAME }))[0];
  const id = listIdOf(created);
  if (!id) throw new Error(`Couldn't create "${CANCEL_LIST_NAME}" list: ${JSON.stringify(created).slice(0, 200)}`);
  console.log(`SlickText: created list "${CANCEL_LIST_NAME}" (${id})`);
  return (stState.cancelListId = id);
}

async function syncCancelledList() {
  const r = { want: 0, toAdd: 0, toRemove: 0, added: 0, removed: 0, notInSlickText: 0, optedOut: 0, errors: [] };
  const listId = await ensureCancelledList();
  r.listId = listId;
  if (!stState.cancelLoaded) {
    try { r.loadedFromList = await loadListMembers(listId, stState.cancelOn); stState.cancelLoaded = true; }
    catch (e) { r.errors.push(`list load: ${String(e.message || e).slice(0, 200)}`); }
  }
  const now = Date.now() / 1000, d90 = now - 90 * 86400, d180 = now - 180 * 86400;
  const want = new Set(), aged = new Set(), activePhones = new Set();
  for (const m of memberIndex.byId.values()) {
    const phone = toE164US(m.phoneNumber);
    if (!phone || (m.email || "").toLowerCase().startsWith("test@")) continue;
    const subs = m.subscriptions || [];
    if (subs.some((s) => s.active)) { activePhones.add(phone); continue; }
    const lastEnd = Math.max(0, ...subs.map((s) => s.expiresAt || 0));
    if (lastEnd > d90 && lastEnd <= now) want.add(phone);
    else if (lastEnd > d180 && lastEnd <= d90) aged.add(phone);
  }
  for (const p of activePhones) { want.delete(p); aged.add(p); } // rejoined -> take off the cancelled list
  for (const p of want) aged.delete(p);
  r.want = want.size;
  const addPhones = [...want].filter((p) => !stState.cancelOn.has(p));
  // Remove people who aged out (90-180 days) or rejoined. Only those we have a contact id for
  // (no extra lookups); after a restart the hourly runs catch up as ids get cached.
  const removePhones = [...aged].filter((p) => !stState.cancelOff.has(p) && stState.contactByPhone.get(p)?.id);
  r.toAdd = addPhones.length; r.toRemove = removePhones.length;

  const ids = [], phones = [];
  const flush = async () => {
    if (!ids.length) return;
    const i2 = ids.splice(0), p2 = phones.splice(0);
    await listChange("POST", i2, listId);
    p2.forEach((p) => { stState.cancelOn.add(p); stState.cancelOff.delete(p); });
    r.added += i2.length;
  };
  for (const phone of addPhones) {
    try {
      const c = await findContact(phone); // only existing, subscribed contacts; never creates new ones
      if (!c) { r.notInSlickText++; stState.cancelOff.add(phone); }
      else if (c.optIn !== "subscribed") r.optedOut++;
      else if (c.id) { ids.push(c.id); phones.push(phone); if (ids.length >= 200) await flush(); }
    } catch (e) { if (r.errors.length < 3) r.errors.push(String(e.message || e)); }
    await sleep(150);
  }
  await flush();
  const rm = [];
  for (const phone of removePhones) {
    const c = stState.contactByPhone.get(phone);
    if (c?.id) rm.push([phone, c.id]);
  }
  if (rm.length) {
    try {
      await listChange("DELETE", rm.map((x) => x[1]), listId);
      r.removed = rm.length;
    } catch (e) { if (r.errors.length < 3) r.errors.push(String(e.message || e)); }
    rm.forEach(([p]) => { stState.cancelOff.add(p); stState.cancelOn.delete(p); });
  }
  return r;
}

async function syncActiveMembersToSlickText({ mode } = {}) {
  mode = (mode || process.env.SLICKTEXT_SYNC_MODE || "dry").toLowerCase() === "live" ? "live" : "dry";
  if (!process.env.SLICKTEXT_API_KEY) return { skipped: "SLICKTEXT_API_KEY not set" };
  if (stState.running) return { skipped: "already running" };
  stState.running = true;
  console.log(`SlickText sync: start (${mode})`);
  const started = Date.now();
  const r = { mode, active: 0, activeWithPhone: 0, ended: 0, toAdd: 0, toRemove: 0, created: 0, added: 0, removed: 0,
              skippedOptedOut: 0, newContacts: 0, lookupErrors: 0, errors: [] };
  try {
    const now = Date.now() / 1000;
    const cutoff = now - 120 * 86400;
    const want = new Map();  // phone -> member (should be on list)
    const drop = new Map();  // phone -> member (access ended recently)
    for (const m of memberIndex.byId.values()) {
      const email = (m.email || "").toLowerCase();
      if (email.startsWith("test@")) continue;
      const subs = m.subscriptions || [];
      const active = subs.some((s) => s.active);
      const phone = toE164US(m.phoneNumber);
      if (active) {
        r.active++;
        if (phone) want.set(phone, m);
      } else if (phone && subs.some((s) => s.expiresAt && s.expiresAt > cutoff)) {
        drop.set(phone, m);
      }
    }
    for (const p of want.keys()) drop.delete(p); // same phone still active on another account
    r.activeWithPhone = want.size;

    // First run after a restart: learn who's already on the list instead of re-adding them all.
    if (!stState.listLoaded) {
      try {
        r.loadedFromList = await loadListMembers(ST.list, stState.onList);
        stState.listLoaded = true;
        console.log(`SlickText: ${r.loadedFromList} contacts already on the active list`);
      } catch (e) {
        r.errors.push(`list load: ${String(e.message || e).slice(0, 200)}`);
      }
    }
    r.ended = drop.size;

    let addPhones = [...want.keys()].filter((p) => !stState.onList.has(p));
    const removePhones = [...drop.keys()].filter((p) => !stState.offList.has(p));
    r.toAdd = addPhones.length;
    r.toRemove = removePhones.length;
    // Safety: if we couldn't read the list, don't push thousands of contacts through the add loop.
    const maxAdds = Number(process.env.SLICKTEXT_MAX_ADDS_PER_RUN || 1500);
    if (!stState.listLoaded && addPhones.length > maxAdds) {
      r.errors.push(`skipped ${addPhones.length} adds: active list not loaded yet (cap ${maxAdds})`);
      addPhones = [];
    }

    // Dry run: check the API works on a small sample, change nothing
    const sample = mode === "dry" ? addPhones.slice(0, 15) : addPhones;
    const addIds = [], addedPhones = [];
    const flushAdds = async () => {
      if (!addIds.length) return;
      const ids = addIds.splice(0), phones = addedPhones.splice(0);
      await listChange("POST", ids);
      phones.forEach((p) => { stState.onList.add(p); stState.offList.delete(p); });
      r.added += ids.length;
      if (r.added % 1000 < 200) console.log(`SlickText sync progress: added ${r.added} of ${r.toAdd}`);
    };
    let looked = 0;
    for (const phone of sample) {
      if (mode === "live" && ++looked % 250 === 0) {
        console.log(`SlickText sync progress: looked up ${looked}/${sample.length}, added ${r.added}, pending ${addIds.length}, created ${r.created}, opted-out ${r.skippedOptedOut}, errors ${r.lookupErrors}${r.errors[0] ? ` (first: ${r.errors[0].slice(0, 160)})` : ""}`);
      }
      try {
        let c = await findContact(phone);
        if (c && c.optIn !== "subscribed") { r.skippedOptedOut++; continue; }
        if (!c) {
          r.newContacts++;
          if (mode === "dry") continue;
          c = await createContact(phone, want.get(phone));
          r.created++;
        }
        if (c?.id) { addIds.push(c.id); addedPhones.push(phone); }
        // Live: add in batches so progress survives a restart
        if (mode === "live" && addIds.length >= 200) await flushAdds();
      } catch (e) {
        r.lookupErrors++;
        if (r.errors.length < 5) r.errors.push(String(e.message || e));
        if (e.status === 401 || e.status === 403 || e.status === 404) break; // wrong key / endpoint: stop
      }
      await sleep(150);
    }

    if (mode === "live") {
      await flushAdds();
      const removeIds = [];
      for (const phone of removePhones) {
        try {
          const c = await findContact(phone);
          if (c?.id) removeIds.push([phone, c.id]);
          else stState.offList.add(phone); // not in SlickText at all
        } catch (e) {
          r.lookupErrors++;
          if (r.errors.length < 5) r.errors.push(String(e.message || e));
        }
        await sleep(150);
      }
      if (removeIds.length) {
        await listChange("DELETE", removeIds.map((x) => x[1]));
        removeIds.forEach(([p]) => { stState.offList.add(p); stState.onList.delete(p); });
        r.removed = removeIds.length;
      }
      try { await checkSlickTextActivity(); } catch {}
      try { r.cancelled = await syncCancelledList(); stState.lastCancel = r.cancelled; }
      catch (e) { r.cancelled = { error: String(e.message || e) }; }
    }
  } catch (e) {
    r.errors.push(String(e.message || e));
  } finally {
    stState.running = false;
    r.seconds = Math.round((Date.now() - started) / 1000);
    stState.last = { at: new Date().toISOString(), ...r };
    console.log("SlickText sync:", JSON.stringify(r));
  }
  return r;
}

// Read-only SlickText activity check 2 minutes after start, so restarts show up in the logs
setTimeout(() => { if (process.env.SLICKTEXT_API_KEY) checkSlickTextActivity().catch(() => {}); }, 2 * 60 * 1000);

app.post("/admin/slicktext-sync", async (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  res.json(await syncActiveMembersToSlickText({ mode: body.mode }));
});
app.get("/admin/slicktext-sync/status", (req, res) => {
  if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  res.json({ ...(stState.last || { note: "not run yet" }), activity: stState.activity });
});

// ---------------------------------------------------------------------------
// Asia's to-do list (used by Riya's reminder calls and texts)
// Stored as HubSpot tasks owned by Asia with body tag [riya-todo], so it survives
// restarts and also shows up in HubSpot. Completed = hs_task_status COMPLETED.
// ---------------------------------------------------------------------------
const TODO_OWNER = process.env.REMINDER_TODO_OWNER_ID || "86840305";
const TODO_TAG = "[riya-todo]";

async function listTodos() {
  const out = []; let after;
  for (let i = 0; i < 5; i++) {
    const d = await hubspot("POST", "/crm/v3/objects/tasks/search", {
      filterGroups: [{ filters: [
        { propertyName: "hubspot_owner_id", operator: "EQ", value: TODO_OWNER },
        { propertyName: "hs_task_status", operator: "NEQ", value: "COMPLETED" },
      ] }],
      properties: ["hs_task_subject", "hs_task_body", "hs_task_status", "hs_createdate"],
      sorts: [{ propertyName: "hs_createdate", direction: "ASCENDING" }],
      limit: 100, ...(after ? { after } : {}),
    });
    out.push(...(d.results || []));
    after = d.paging?.next?.after;
    if (!after) break;
  }
  return out
    .filter((t) => (t.properties.hs_task_body || "").includes(TODO_TAG))
    .map((t) => ({ id: t.id, item: t.properties.hs_task_subject }));
}

async function addTodo(item) {
  item = String(item || "").trim().slice(0, 200);
  item = item.charAt(0).toUpperCase() + item.slice(1);
  if (!item) throw new Error("empty item");
  const existing = await listTodos();
  const dup = existing.find((t) => t.item.toLowerCase() === item.toLowerCase());
  if (dup) return { ...dup, duplicate: true };
  const t = await hubspot("POST", "/crm/v3/objects/tasks", { properties: {
    hs_task_subject: item,
    hs_task_body: `${TODO_TAG} Added via Riya`,
    hs_task_status: "NOT_STARTED",
    hs_task_type: "TODO",
    hs_timestamp: new Date().toISOString(),
    hubspot_owner_id: TODO_OWNER,
  } });
  return { id: t.id, item };
}

const TODO_STOP = new Set("the a an to my i on in for of and with about up off it is be that this get".split(" "));
const words = (x) => String(x).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w && !TODO_STOP.has(w));
function matchTodo(todos, said) {
  const sw = new Set(words(said));
  if (!sw.size) return { best: null, scored: [] };
  const scored = todos.map((t) => {
    const tw = words(t.item);
    const hits = tw.filter((w) => sw.has(w) || [...sw].some((s) => s.length > 3 && (w.startsWith(s) || s.startsWith(w)))).length;
    return { ...t, score: tw.length ? hits / Math.min(tw.length, sw.size) : 0, hits };
  }).filter((x) => x.hits > 0).sort((a, b) => b.score - a.score || b.hits - a.hits);
  const best = scored[0] && scored[0].score >= 0.5 && (!scored[1] || scored[0].score > scored[1].score) ? scored[0] : null;
  return { best, scored };
}

async function completeTodo(said) {
  const todos = await listTodos();
  const { best, scored } = matchTodo(todos, said);
  if (!best) return { done: false, candidates: scored.slice(0, 3).map((x) => x.item), all: todos.map((t) => t.item) };
  await hubspot("PATCH", `/crm/v3/objects/tasks/${best.id}`, { properties: { hs_task_status: "COMPLETED" } });
  return { done: true, item: best.item, remaining: todos.length - 1 };
}

function todoAuthOk(req) {
  return process.env.REMINDER_CALL_TOKEN && req.headers["x-reminder-token"] === process.env.REMINDER_CALL_TOKEN;
}
function bodyJson(req) {
  try { return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch { return {}; }
}
// For texts / admin: GET list, POST add {item} or {items:[..]}, POST done {item}
app.get("/reminder-list", async (req, res) => {
  if (!todoAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try { const t = await listTodos(); res.json({ count: t.length, items: t.map((x) => x.item) }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post("/reminder-list/add", async (req, res) => {
  if (!todoAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  const b = bodyJson(req); const items = b.items || (b.item ? [b.item] : []);
  try { const added = []; for (const i of items) added.push(await addTodo(i)); res.json({ added }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post("/reminder-list/done", async (req, res) => {
  if (!todoAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try { res.json(await completeTodo(bodyJson(req).item)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Asia texting Riya to update her list (called by the Zapier "Asia → Riya to-do texts" Zap,
// which only fires for Asia's own number). Body {message}. Returns {reply} to text back.
//   "done 2" / "done 2, 5" / "done channing" / "called channing" / "finished the fiverr thing"
//   "add call the bank" / "new ..." / "remind me to ..."
//   "list" / "?"  -> current list
async function handleTodoText(msg) {
  const raw = String(msg || "").trim();
  const t = raw.toLowerCase();
  const fmt = (items) => items.length ? items.map((x, i) => `${i + 1}. ${x.item}`).join("\n") : "(nothing left 🎉)";
  if (!t || /^(list|todo|to-do|to do|\?|what'?s (on )?my list)\b/.test(t)) {
    const todos = await listTodos();
    return `📝 Your list:\n${fmt(todos)}\n\nReply "done 2" or "add ..." to update.`;
  }
  const addM = raw.match(/^\s*(?:add|new|remind me to|put)\s*[:\-]?\s*(.+)$/i);
  if (addM) {
    const items = addM[1].split(/\n|;/).map((s) => s.trim()).filter(Boolean);
    const out = [];
    for (const it of items) out.push(await addTodo(it.replace(/\s+(to|on) (my|the) list$/i, "")));
    const todos = await listTodos();
    return `➕ Added: ${out.map((o) => `"${o.item}"${o.duplicate ? " (already there)" : ""}`).join(", ")}\n\n📝 Your list:\n${fmt(todos)}`;
  }
  // done ...  (numbers or words)
  const doneM = raw.match(/^\s*(?:done|did|finished|completed|complete|crossed off|cross off|check off|checked off|x)\b\s*[:\-]?\s*(.*)$/i);
  const target = doneM ? doneM[1] : raw;
  const todos = await listTodos();
  const nums = target.match(/^\s*#?\d+(\s*(,|and|&|\s)\s*#?\d+)*\s*$/) ? target.match(/\d+/g).map(Number) : null;
  if (nums) {
    const picks = [...new Set(nums)].map((n) => todos[n - 1]).filter(Boolean);
    if (!picks.length) return `Hmm, I don't see that number. 📝 Your list:\n${fmt(todos)}`;
    for (const p of picks) await hubspot("PATCH", `/crm/v3/objects/tasks/${p.id}`, { properties: { hs_task_status: "COMPLETED" } });
    const left = await listTodos();
    return `✅ Crossed off: ${picks.map((p) => `"${p.item}"`).join(", ")}\n\n📝 Still on your list:\n${fmt(left)}`;
  }
  const { best, scored } = matchTodo(todos, target);
  if (best && (doneM || /\b(did|done|called|sent|finished|registered|transferred|talked|emailed|checked|handled|took care)\b/i.test(raw))) {
    await hubspot("PATCH", `/crm/v3/objects/tasks/${best.id}`, { properties: { hs_task_status: "COMPLETED" } });
    const left = await listTodos();
    return `✅ Crossed off: "${best.item}"\n\n📝 Still on your list:\n${fmt(left)}`;
  }
  if (doneM && scored.length) {
    return `Which one? Reply "done" + the number:\n${fmt(todos)}`;
  }
  return `I didn't catch that 🙈 Reply "done 2" (or "done channing") to cross off, "add ..." to add, or "list" to see it.\n\n📝 Your list:\n${fmt(todos)}`;
}
app.post("/reminder-list/text", async (req, res) => {
  if (!todoAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try { res.json({ reply: (await handleTodoText(bodyJson(req).message || req.query.message)).slice(0, 900) }); }
  catch (e) { console.error(e); res.json({ reply: "Sorry, I couldn't update your list right now. Try again in a bit." }); }
});

// Retell custom functions for the reminder agent (only honored on Asia's reminder calls)
const isReminderCall = (req) => req.body?.call?.metadata?.purpose === "asia-reminder";
app.post("/riya-todo/done", verifyRetell, async (req, res) => {
  if (!isReminderCall(req)) return res.json({ result: "Not available on this call." });
  try {
    const r = await completeTodo(req.body?.args?.item);
    if (r.done) return res.json({ result: `Crossed off: "${r.item}". ${r.remaining} item(s) left.` });
    return res.json({ result: r.candidates.length
      ? `Not sure which one she means. Ask her to pick: ${r.candidates.join(" / ")}`
      : `No matching item. Her current list: ${r.all.join(" / ")}` });
  } catch (e) { console.error(e); res.json({ result: "Couldn't update the list right now; tell her it'll be fixed and to text the change instead." }); }
});
app.post("/riya-todo/add", verifyRetell, async (req, res) => {
  if (!isReminderCall(req)) return res.json({ result: "Not available on this call." });
  try {
    const r = await addTodo(req.body?.args?.item);
    res.json({ result: r.duplicate ? `"${r.item}" is already on the list.` : `Added: "${r.item}".` });
  } catch (e) { console.error(e); res.json({ result: "Couldn't add it right now." }); }
});

// ---------------------------------------------------------------------------
// Reminder calls for Asia (Riya calls her and reads her to-do list)
//   POST /reminder-call   header x-reminder-token: REMINDER_CALL_TOKEN
//        body {"extra": "<time-sensitive items>", "kind": "daily"|"urgent"}; the to-do list comes from HubSpot
//   GET  /reminder-call/info   (same header) -> phone numbers + agents, for setup
// Always calls REMINDER_CALL_TO (Asia's cell) and nobody else.
// Env: REMINDER_CALL_TOKEN, REMINDER_CALL_TO (+1706...), optional
//      RETELL_REMINDER_FROM (+1...), RETELL_REMINDER_AGENT_ID, RETELL_REMINDER_VOICE_ID
// ---------------------------------------------------------------------------
const RETELL_BASE = "https://api.retellai.com";
async function retellApi(method, path, body) {
  const r = await fetch(RETELL_BASE + path, {
    method,
    headers: { Authorization: `Bearer ${process.env.RETELL_API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new Error(`Retell ${method} ${path} ${r.status}: ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)}`);
  return data;
}
const REMINDER_AGENT_NAME = "Riya Reminders v2 (Asia only)";
let reminderAgentId = process.env.RETELL_REMINDER_AGENT_ID || null;

async function listAll(method, path) {
  const out = []; let key;
  for (let i = 0; i < 10; i++) {
    const body = method === "POST" ? { limit: 100, ...(key ? { pagination_key: key } : {}) } : undefined;
    const q = method === "GET" ? `?limit=100${key ? `&pagination_key=${encodeURIComponent(key)}` : ""}` : "";
    const d = await retellApi(method, path + q, body);
    const items = Array.isArray(d) ? d : d?.items || [];
    out.push(...items);
    if (Array.isArray(d) || !d?.has_more || !d?.pagination_key) break;
    key = d.pagination_key;
  }
  return out;
}
const listPhoneNumbers = () => listAll("GET", "/v2/list-phone-numbers");
const listAgents = () => listAll("POST", "/v2/list-agents");

async function pickFromNumber() {
  if (process.env.RETELL_REMINDER_FROM) return process.env.RETELL_REMINDER_FROM;
  const nums = await listPhoneNumbers();
  const n = (nums || []).find((x) => x.outbound_agent_id || x.inbound_agent_id) || (nums || [])[0];
  if (!n) throw new Error("No Retell phone number on this account");
  return n.phone_number;
}

async function ensureReminderAgent() {
  if (reminderAgentId) return reminderAgentId;
  const agents = await listAgents();
  const existing = (agents || []).find((a) => a.agent_name === REMINDER_AGENT_NAME);
  if (existing) return (reminderAgentId = existing.agent_id);
  // Reuse the voice of the existing Riya support agent so it sounds the same
  let voiceId = process.env.RETELL_REMINDER_VOICE_ID;
  if (!voiceId) {
    const riya = (agents || []).find((a) => /riya/i.test(a.agent_name || "")) || (agents || [])[0];
    voiceId = riya?.voice_id;
  }
  if (!voiceId) throw new Error("Could not find a voice to use; set RETELL_REMINDER_VOICE_ID");
  const base = (process.env.PUBLIC_BASE_URL || `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`).replace(/\/$/, "");
  const llm = await retellApi("POST", "/create-retell-llm", {
    general_prompt:
      "You are Riya, Asia Varner's personal assistant at Honey Drip Network. You are calling Asia (the owner) with her reminders. " +
      "Be warm, upbeat and brief. Speak naturally: no emojis, no symbols, say addresses normally.\n\n" +
      "TODAY'S TIME-SENSITIVE ITEMS (say these first, if any):\n{{extra}}\n\n" +
      "HER TO-DO LIST:\n{{todos}}\n\n" +
      "HOW THE CALL GOES:\n" +
      "1. Mention any time-sensitive items first.\n" +
      "2. Read her to-do list, briefly.\n" +
      "3. Ask: \"Have you crossed any of these off yet?\" For EACH item she says is done, call mark_done with her words for it, " +
      "then confirm it's crossed off. If mark_done says it isn't sure which item, ask her to pick and call it again.\n" +
      "4. Ask: \"Anything you want me to add?\" For EACH new thing, call add_item with a short, clear to-do (e.g. 'Call the CPA about residency'). Confirm it was added.\n" +
      "5. When she's done, say a quick upbeat goodbye and call end_call.\n" +
      "Only change the list when she clearly asks. Keep the call under 4 minutes. " +
      "If you reach voicemail: leave a short message with the most important one or two items, say the full list is in her texts, and end the call. " +
      "Never discuss anything else and never share member data.",
    begin_message: "Hey Asia, it's Riya with your reminders. You got a quick minute?",
    general_tools: [
      { type: "end_call", name: "end_call", description: "End the call after saying goodbye." },
      { type: "custom", name: "mark_done", url: `${base}/riya-todo/done`, speak_during_execution: false, speak_after_execution: true,
        description: "Cross an item off Asia's to-do list when she says it's done.",
        parameters: { type: "object", properties: { item: { type: "string", description: "The to-do she finished, in her words" } }, required: ["item"] } },
      { type: "custom", name: "add_item", url: `${base}/riya-todo/add`, speak_during_execution: false, speak_after_execution: true,
        description: "Add a new item to Asia's to-do list when she asks.",
        parameters: { type: "object", properties: { item: { type: "string", description: "Short, clear to-do to add" } }, required: ["item"] } },
    ],
  });
  const agent = await retellApi("POST", "/create-agent", {
    agent_name: REMINDER_AGENT_NAME,
    response_engine: { type: "retell-llm", llm_id: llm.llm_id },
    voice_id: voiceId,
    end_call_after_silence_ms: 20000,
    enable_voicemail_detection: true,
    voicemail_message: "Hey Asia, it's Riya with your reminders. Sorry I missed you! Your full list is in your texts, and you can reply done or add to update it. Talk soon!",
    max_call_duration_ms: 420000,
  });
  return (reminderAgentId = agent.agent_id);
}

function reminderAuthOk(req) {
  return process.env.REMINDER_CALL_TOKEN && req.headers["x-reminder-token"] === process.env.REMINDER_CALL_TOKEN;
}

app.get("/reminder-call/info", async (req, res) => {
  if (!reminderAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try {
    const [nums, agents] = await Promise.all([listPhoneNumbers(), listAgents()]);
    res.json({
      to: process.env.REMINDER_CALL_TO || null,
      reminderAgentId,
      phoneNumbers: (nums || []).map((n) => ({ phone_number: n.phone_number, nickname: n.nickname, inbound_agent_id: n.inbound_agent_id, outbound_agent_id: n.outbound_agent_id })),
      agents: [...new Map((agents || []).map((a) => [a.agent_id, { agent_id: a.agent_id, agent_name: a.agent_name, voice_id: a.voice_id }])).values()],
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Place one reminder call. If it isn't answered (no answer / busy / voicemail),
// call back ONCE about 30 minutes later (retries never retry).
const MISSED = new Set(["dial_no_answer", "dial_busy", "dial_failed", "voicemail_reached", "machine_detected", "error_no_audio_received"]);
async function placeReminderCall({ extra, kind, isRetry = false }) {
  const to = process.env.REMINDER_CALL_TO;
  if (!to) throw new Error("REMINDER_CALL_TO not set");
  const todos = await listTodos();
  const todoText = todos.length ? todos.map((t, i) => `${i + 1}. ${t.item}`).join("\n") : "Her list is empty right now.";
  const agentId = await ensureReminderAgent();
  const from = await pickFromNumber();
  const call = await retellApi("POST", "/v2/create-phone-call", {
    from_number: from,
    to_number: to,
    override_agent_id: agentId,
    retell_llm_dynamic_variables: { extra, todos: todoText },
    metadata: { purpose: "asia-reminder", kind, retry: isRetry },
  });
  console.log(`Reminder call placed: ${call.call_id} (${kind}${isRetry ? ", retry" : ""})`);
  if (!isRetry) watchForMiss(call.call_id, { extra, kind });
  return { call_id: call.call_id, from, agent_id: agentId };
}
function watchForMiss(callId, args) {
  let checks = 0;
  const check = async () => {
    checks++;
    try {
      const c = await retellApi("GET", `/v2/get-call/${callId}`);
      if (c.call_status !== "ended" && c.call_status !== "error") {
        if (checks < 10) setTimeout(check, 2 * 60 * 1000);
        return;
      }
      const reason = c.disconnection_reason || "";
      const talked = (c.duration_ms || 0) > 20000 && !MISSED.has(reason);
      console.log(`Reminder call ${callId} ended: ${reason} (${Math.round((c.duration_ms || 0) / 1000)}s)`);
      if (!talked) {
        console.log("Reminder call missed; calling back once in 30 minutes");
        setTimeout(() => placeReminderCall({ ...args, isRetry: true }).catch((e) => console.error("Reminder retry failed:", e)), 30 * 60 * 1000);
      }
    } catch (e) {
      console.error("Reminder call check failed:", e);
      if (checks < 10) setTimeout(check, 2 * 60 * 1000);
    }
  };
  setTimeout(check, 3 * 60 * 1000);
}

// Look up recent reminder calls (status, recording, transcript). Same token.
//   GET /reminder-call/calls?limit=5        GET /reminder-call/calls/:id
const summarizeCall = (c) => ({
  call_id: c.call_id, status: c.call_status, start: c.start_timestamp ? new Date(c.start_timestamp).toISOString() : null,
  duration_s: Math.round((c.duration_ms || 0) / 1000), disconnection_reason: c.disconnection_reason,
  agent_id: c.agent_id, metadata: c.metadata, extra: c.retell_llm_dynamic_variables?.extra,
  recording_url: c.recording_url || null, transcript: c.transcript || null,
});
app.get("/reminder-call/calls/:id", async (req, res) => {
  if (!reminderAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try { res.json(summarizeCall(await retellApi("GET", `/v2/get-call/${encodeURIComponent(req.params.id)}`))); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.get("/reminder-call/calls", async (req, res) => {
  if (!reminderAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  try {
    const limit = Math.min(Number(req.query.limit) || 5, 20);
    const d = await retellApi("POST", "/v2/list-calls", { limit: 50, sort_order: "descending" });
    const calls = (Array.isArray(d) ? d : d?.items || []).filter((c) => c.metadata?.purpose === "asia-reminder").slice(0, limit);
    res.json(calls.map(summarizeCall));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.post("/reminder-call", async (req, res) => {
  if (!reminderAuthOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  const extra = String(body.extra || body.reminders || "").trim().slice(0, 2000) || "None today.";
  try {
    res.json({ ok: true, ...(await placeReminderCall({ extra, kind: body.kind || "daily" })) });
  } catch (e) {
    console.error("Reminder call failed:", e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------------------------------------------------------------------------
// Discord role auto fix (every 20 minutes, and after each hourly member refresh)
// Memberful only pushes roles to Discord and sometimes misses one (for example,
// trial -> paid doesn't update the role). This job compares Memberful with Discord
// and fixes the gaps:
//  1. Plan roles: a member with an ACTIVE Memberful subscription, a linked Discord
//     account and no role for that plan gets the plan's role (the same role
//     Memberful would give, so Memberful's own sync leaves it alone). Never removes
//     plan roles: Memberful does that itself when a plan ends.
//  2. Unlocked roles (optional, only once ROLE_FIX_UNLOCK_MAP is set): the roles
//     that open the paid channels after the new-member tour. Added when the member
//     has an active plan (and the onboarded role, if ROLE_FIX_ONBOARDED_ROLE is
//     set); removed when they have no active plan. These roles must NOT be mapped
//     to plans in Memberful, so Memberful never touches them.
// Safe by default:
//  - ROLE_FIX_MODE: "dry" (default) only reports what it would change,
//    "live" changes roles, "off" does nothing.
//  - Waits ROLE_FIX_GRACE_MIN (default 15) after a purchase so it doesn't race
//    Memberful's own sync.
//  - Caps per run: ROLE_FIX_MAX_ADDS (default 300), ROLE_FIX_MAX_REMOVES (default 25).
//    Over the remove cap it removes nothing and sends an alert instead.
//  - Skips a run if the member list is empty or stale.
//  - Without the bulk member list it looks up ROLE_FIX_LOOKUPS_PER_RUN (default 2500)
//    members a run: new or changed plans first, so new buyers are covered quickly.
// Env: ROLE_FIX_BOT_TOKEN = a bot with Manage Roles whose top role sits ABOVE every
//      role it gives (e.g. HD Mod). Falls back to DISCORD_BOT_TOKEN for reading.
//      ROLE_FIX_UNLOCK_MAP = JSON, plan role name -> unlocked role name, e.g.
//      {"All Access":"All Access - Unlocked","Live Trading":"Live Trading - Unlocked"}
//      ROLE_FIX_ONBOARDED_ROLE = role name given when the tour is done (optional)
//      ROLE_FIX_HUBSPOT_NOTES = "off" to skip notes on HubSpot contacts (live mode)
// Admin (header x-admin-token):
//   GET  /admin/role-fix/status       last run: what changed or would change
//   POST /admin/role-fix/run          run now ({"mode":"dry"} to force a dry run)
// ---------------------------------------------------------------------------

const ROLE_FIX_EVERY_MS = 20 * 60 * 1000;
const roleFix = { running: false, lastRun: null, lastMode: null, durationS: 0, checked: 0, adds: [], removes: [], skipped: [], errors: [], note: null };

function roleFixMode() {
  const m = String(process.env.ROLE_FIX_MODE || "dry").toLowerCase();
  return ["off", "dry", "live"].includes(m) ? m : "dry";
}
function roleFixNum(name, dflt) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}
function roleFixUnlockMap() {
  try {
    const raw = process.env.ROLE_FIX_UNLOCK_MAP;
    if (!raw) return null;
    const obj = JSON.parse(raw);
    const map = new Map();
    for (const [k, v] of Object.entries(obj || {})) if (k && v) map.set(String(k).toLowerCase(), String(v));
    return map.size ? map : null;
  } catch (e) {
    roleFix.errors.push(`ROLE_FIX_UNLOCK_MAP is not valid JSON: ${e.message}`);
    return null;
  }
}

async function discordWrite(method, path, reason) {
  const token = process.env.ROLE_FIX_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, "X-Audit-Log-Reason": encodeURIComponent(reason).slice(0, 500) },
    });
    if (r.status === 429) {
      const wait = Number((await r.json().catch(() => ({}))).retry_after || 1);
      await new Promise((res) => setTimeout(res, Math.min(wait, 10) * 1000));
      continue;
    }
    return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
  }
  return { status: 429, body: null };
}

// Every guild role, name -> id (lowercased names)
async function guildRolesByName() {
  const { status, body } = await discordApi(`/guilds/${process.env.DISCORD_GUILD_ID}/roles`);
  if (status !== 200 || !Array.isArray(body)) throw new Error(`Discord roles list -> ${status}`);
  const byName = new Map();
  const byId = new Map();
  for (const r of body) { byName.set(String(r.name).toLowerCase(), r.id); byId.set(r.id, r.name); }
  return { byName, byId };
}

// Discord member roles for the given user ids. Uses the bulk member list when the
// bot is allowed to read it. Otherwise it looks members up one by one, which is slow
// (~21k members), so it keeps a cache: each run looks up new or changed members first,
// then anyone flagged last time, then the oldest checks, up to ROLE_FIX_LOOKUPS_PER_RUN.
const roleCache = new Map(); // discordId -> { roles: [roleIds] | null (not in server), sig, checkedAt, flagged }
async function guildMemberRoles(ids, sigs) {
  const gid = process.env.DISCORD_GUILD_ID;
  const wanted = new Set(ids);
  if (discordNames.mode !== "one_by_one") {
    const roles = new Map();
    let after = "0";
    let ok = true;
    for (let page = 0; page < 200; page++) {
      const { status, body } = await discordApi(`/guilds/${gid}/members?limit=1000&after=${after}`);
      if (status !== 200 || !Array.isArray(body)) { ok = false; break; }
      for (const m of body) if (m.user?.id && wanted.has(m.user.id)) roles.set(m.user.id, m.roles || []);
      if (body.length < 1000) break;
      after = body[body.length - 1].user.id;
    }
    if (ok) {
      const now = Date.now();
      for (const id of ids) roleCache.set(id, { roles: roles.get(id) || null, sig: sigs.get(id), checkedAt: now, flagged: false });
      return { roles, mode: "server_list", looked_up: ids.length };
    }
  }
  const perRun = roleFixNum("ROLE_FIX_LOOKUPS_PER_RUN", 2500);
  const rank = (id) => {
    const c = roleCache.get(id);
    if (!c || c.sig !== sigs.get(id)) return 0; // new or plan changed
    if (c.flagged) return 1;                    // needed a fix last time
    return 2;                                   // routine re-check, oldest first
  };
  const order = [...ids].sort((a, b) => (rank(a) - rank(b)) || ((roleCache.get(a)?.checkedAt || 0) - (roleCache.get(b)?.checkedAt || 0)));
  const due = order.slice(0, perRun);
  for (const id of due) {
    const { status, body } = await discordApi(`/guilds/${gid}/members/${id}`);
    if (status === 200) roleCache.set(id, { roles: body.roles || [], sig: sigs.get(id), checkedAt: Date.now(), flagged: false });
    else if (status === 404) roleCache.set(id, { roles: null, sig: sigs.get(id), checkedAt: Date.now(), flagged: false });
    else throw new Error(`Discord member ${id} -> ${status}`);
    await new Promise((r) => setTimeout(r, 60));
  }
  // Answer from the cache, but only for members whose plan hasn't changed since their last check
  const roles = new Map();
  for (const id of ids) {
    const c = roleCache.get(id);
    if (c && c.roles && c.sig === sigs.get(id)) roles.set(id, c.roles);
  }
  return { roles, mode: "one_by_one", looked_up: due.length, not_yet_checked: ids.filter((id) => !roleCache.has(id)).length };
}

async function noteOnContact(email, text) {
  if (!email || !process.env.HUBSPOT_TOKEN || String(process.env.ROLE_FIX_HUBSPOT_NOTES).toLowerCase() === "off") return;
  try {
    const found = await hubspot("POST", "/crm/v3/objects/contacts/search", {
      filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }], limit: 1, properties: ["email"],
    });
    const contactId = found?.results?.[0]?.id;
    if (!contactId) return;
    await hubspot("POST", "/crm/v3/objects/notes", {
      properties: { hs_timestamp: new Date().toISOString(), hs_note_body: text },
      associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] }],
    });
  } catch (e) {
    console.error("Role fix HubSpot note failed:", String(e.message || e).slice(0, 200));
  }
}

async function roleFixAlert(text) {
  const push = process.env.ALERT_NTFY_TOPIC;
  if (!push) return;
  await fetch(`https://ntfy.sh/${encodeURIComponent(push)}`, {
    method: "POST", headers: { Title: "HDN Discord role fix", Priority: "high" }, body: text,
  }).catch(() => {});
}

async function runRoleFix({ forceMode } = {}) {
  const mode = forceMode || roleFixMode();
  if (mode === "off") return { skipped: "ROLE_FIX_MODE is off" };
  if (roleFix.running) return { skipped: "already running" };
  if (!process.env.DISCORD_GUILD_ID || !(process.env.ROLE_FIX_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN)) return { skipped: "Discord not configured" };
  if (mode === "live" && !process.env.ROLE_FIX_BOT_TOKEN) return { skipped: "live mode needs ROLE_FIX_BOT_TOKEN (a bot with Manage Roles)" };
  if (!memberIndex.ready || memberIndex.byId.size < 1000 || Date.now() - memberIndex.builtAt > 3 * 60 * 60 * 1000) {
    return { skipped: "member list not ready or stale" };
  }

  roleFix.running = true;
  const started = Date.now();
  const adds = [], removes = [], skipped = [], errors = [];
  roleFix.errors = [];
  try {
    const now = Math.floor(Date.now() / 1000);
    const grace = roleFixNum("ROLE_FIX_GRACE_MIN", 15) * 60;
    const unlockMap = roleFixUnlockMap();
    const onboardedName = (process.env.ROLE_FIX_ONBOARDED_ROLE || "").trim().toLowerCase();
    const { byName, byId } = await guildRolesByName();
    const onboardedId = onboardedName ? byName.get(onboardedName) : null;
    if (onboardedName && !onboardedId) errors.push(`Onboarded role "${process.env.ROLE_FIX_ONBOARDED_ROLE}" not found in the server`);
    const unlockedIds = new Set();
    if (unlockMap) for (const name of unlockMap.values()) {
      const id = byName.get(name.toLowerCase());
      if (id) unlockedIds.add(id); else errors.push(`Unlocked role "${name}" not found in the server`);
    }

    // Group Memberful accounts by linked Discord id (one Discord user can sit on
    // several Memberful accounts, e.g. an old one and a new one)
    const byDiscord = new Map(); // discordId -> { emails:Set, planRoleNames:Set, active:boolean, recentEnd:boolean }
    for (const raw of memberIndex.byId.values()) {
      if (!raw.discordUserId) continue;
      const id = String(raw.discordUserId);
      const m = withLaunchPass(raw);
      const g = byDiscord.get(id) || { emails: new Set(), planRoleNames: new Set(), active: false, recentEnd: false, settled: true };
      if (m.email) g.emails.add(String(m.email).toLowerCase());
      for (const s of m.subscriptions || []) {
        if (s.active) {
          g.active = true;
          // Only Memberful plans get plan roles (LaunchPass and Whop have their own Discord bots)
          if (!isExternalSub(s)) {
            const activated = s.activatedAt || s.createdAt || 0;
            if (now - activated < grace) g.settled = false;
            const expected = expectedRolesForPlan(s.plan?.name, s);
            // Only give paid roles to members who actually paid (rules agreed Dec 14, 2026):
            //  - past due (card failing): wait until the payment goes through
            //  - trial plan past its trial (or with no trial end date): needs a real payment after the trial / signup
            const onTrialNow = !!(s.trialEndAt && s.trialEndAt > now);
            const isTrialPlan = /trial/i.test(s.plan?.name || "");
            const paidSince = (t) => (m.orders || []).some((o) => o.status === "completed" && (o.totalCents || 0) > 0 && Number(o.createdAt) >= t);
            let holdReason = null;
            if (expected.length && !onTrialNow) {
              if (s.pastDue) holdReason = "payment failed (past due)";
              else if (isTrialPlan && !paidSince(s.trialEndAt ? s.trialEndAt - 86400 : (s.activatedAt || s.createdAt || 0))) holdReason = "trial ended but no payment found";
            }
            if (holdReason) { (g.holds ||= []).push(`${s.plan?.name}: ${holdReason}`); continue; }
            if (expected.length) {
              g.planRoleNames.add(expected.join("|"));
              (g.planNames ||= new Map()).set(expected.join("|"), s.plan?.name || "");
              // For converted trials: was a real payment made after the trial ended?
              if (s.trialEndAt && s.trialEndAt < now) {
                const paidAfter = (m.orders || []).some((o) => o.status === "completed" && (o.totalCents || 0) > 0 && Number(o.createdAt) >= s.trialEndAt - 86400);
                (g.convInfo ||= new Map()).set(expected.join("|"), { paidAfter, pastDue: !!s.pastDue, autorenew: !!s.autorenew });
              }
            }
          }
        } else if (s.expiresAt && now - s.expiresAt < 14 * 86400) g.recentEnd = true;
      }
      byDiscord.set(id, g);
    }

    // Same roles are given by LaunchPass and Whop: never take access away from their active members
    const externalActive = externalActiveDiscordIds();
    // Who to look at in Discord: everyone active, plus (for unlocked roles) anyone whose plan just ended
    let notInServer = 0;
    let activeNoDiscord = 0;
    for (const raw of memberIndex.byId.values()) {
      if (raw.discordUserId) continue;
      if ((withLaunchPass(raw).subscriptions || []).some((x) => x.active && !isExternalSub(x))) activeNoDiscord++;
    }
    const ids = [...byDiscord.entries()].filter(([, g]) => g.active || (unlockMap && g.recentEnd)).map(([id]) => id);
    const sigs = new Map(ids.map((id) => { const g = byDiscord.get(id); return [id, `${g.active ? 1 : 0}:${[...g.planRoleNames].sort().join(",")}`]; }));
    const { roles: memberRoles, mode: listMode, looked_up, not_yet_checked } = await guildMemberRoles(ids, sigs);
    roleFix.lookedUp = looked_up;
    roleFix.notYetChecked = not_yet_checked || 0;
    roleFix.checked = ids.length;

    for (const id of ids) {
      const g = byDiscord.get(id);
      const have = memberRoles.get(id);
      if (!have) { if (g.active && listMode === "server_list") notInServer++; continue; } // not in the server (#get-access / nudges cover that)
      const haveSet = new Set(have);
      const who = [...g.emails][0] || "";

      if (g.active && !g.settled) { skipped.push({ discordId: id, email: who, reason: "bought in the last few minutes, waiting for Memberful" }); continue; }

      // 1. Plan roles
      const wantedPlanIds = new Set();
      for (const group of g.planRoleNames) {
        const names = group.split("|");
        const ids2 = names.map((n) => byName.get(n.toLowerCase())).filter(Boolean);
        if (!ids2.length) { skipped.push({ discordId: id, email: who, reason: `no Discord role named ${names.join(" or ")}` }); continue; }
        ids2.forEach((r) => wantedPlanIds.add(r));
        if (!ids2.some((r) => haveSet.has(r))) adds.push({ discordId: id, email: who, roleId: ids2[0], role: byId.get(ids2[0]), kind: "plan",
          plan: g.planNames?.get(group) || "", has: have.map((r) => byId.get(r)).filter(Boolean), conv: g.convInfo?.get(group) || null });
      }

      // 2. Unlocked roles
      if (unlockMap) {
        const wantUnlocked = new Set();
        const onboarded = !onboardedId || haveSet.has(onboardedId);
        if (g.active && onboarded) {
          for (const pr of wantedPlanIds) {
            const uName = unlockMap.get(String(byId.get(pr)).toLowerCase());
            const uId = uName && byName.get(uName.toLowerCase());
            if (uId) wantUnlocked.add(uId);
          }
          for (const u of wantUnlocked) if (!haveSet.has(u)) adds.push({ discordId: id, email: who, roleId: u, role: byId.get(u), kind: "unlocked" });
        }
        if (!g.active && !externalActive.has(id)) {
          for (const u of unlockedIds) if (haveSet.has(u)) removes.push({ discordId: id, email: who, roleId: u, role: byId.get(u), kind: "unlocked" });
        }
      }
    }

    const maxAdds = roleFixNum("ROLE_FIX_MAX_ADDS", 300);
    const maxRemoves = roleFixNum("ROLE_FIX_MAX_REMOVES", 25);
    let doAdds = adds, doRemoves = removes;
    if (adds.length > maxAdds) {
      roleFix.note = `${adds.length} roles to add is over the cap of ${maxAdds}; adding the first ${maxAdds} this run.`;
      doAdds = adds.slice(0, maxAdds);
    } else roleFix.note = null;
    if (removes.length > maxRemoves) {
      const msg = `${removes.length} Unlocked roles would be removed, over the safety cap of ${maxRemoves}. Removed none. Check /admin/role-fix/status.`;
      roleFix.note = (roleFix.note ? roleFix.note + " " : "") + msg;
      doRemoves = [];
      if (mode === "live") await roleFixAlert(msg);
    }

    if (mode === "live") {
      const gid = process.env.DISCORD_GUILD_ID;
      for (const a of doAdds) {
        const r = await discordWrite("PUT", `/guilds/${gid}/members/${a.discordId}/roles/${a.roleId}`, `Role auto fix: active Memberful plan (${a.email || "member"})`);
        a.result = r.status === 204 ? "added" : `failed (${r.status}${r.body?.message ? `: ${r.body.message}` : ""})`;
        if (r.status === 204) await noteOnContact(a.email, `Discord role auto fix: added the <b>${a.role}</b> role (they have an active plan but were missing it).`);
        await new Promise((res) => setTimeout(res, 250));
      }
      for (const d of doRemoves) {
        const r = await discordWrite("DELETE", `/guilds/${gid}/members/${d.discordId}/roles/${d.roleId}`, `Role auto fix: no active plan (${d.email || "member"})`);
        d.result = r.status === 204 ? "removed" : `failed (${r.status}${r.body?.message ? `: ${r.body.message}` : ""})`;
        if (r.status === 204) await noteOnContact(d.email, `Discord role auto fix: removed the <b>${d.role}</b> role (no active plan).`);
        await new Promise((res) => setTimeout(res, 250));
      }
    } else {
      for (const a of doAdds) a.result = "would add";
      for (const d of doRemoves) d.result = "would remove";
    }

    // Flag anyone needing a fix so they're re-checked first next run; update the cache after live writes
    for (const x of [...adds, ...removes]) {
      const c = roleCache.get(x.discordId);
      if (!c) continue;
      c.flagged = true;
      if (x.result === "added" && c.roles && !c.roles.includes(x.roleId)) c.roles.push(x.roleId);
      if (x.result === "removed" && c.roles) c.roles = c.roles.filter((r) => r !== x.roleId);
    }

    roleFix.adds = adds;
    roleFix.removes = removes;
    roleFix.skipped = skipped.slice(0, 200);
    roleFix.errors = errors;
    roleFix.listMode = listMode;
    console.log(`Role fix (${mode}, ${listMode}): ${ids.length} linked members, looked up ${looked_up}, not yet checked ${not_yet_checked || 0}; ${adds.length} to add, ${removes.length} to remove, ${skipped.length} skipped`);
    const holdCounts = {};
    for (const g of byDiscord.values()) for (const h of g.holds || []) { const k = h.split(": ").slice(1).join(": "); holdCounts[k] = (holdCounts[k] || 0) + 1; }
    if (Object.keys(holdCounts).length) console.log(`Role fix on hold (not given a paid role until they pay): ${JSON.stringify(holdCounts)}`);
    console.log(`Role fix access gaps: ${activeNoDiscord} active Memberful members have no Discord linked; ${listMode === "server_list" ? notInServer : "?"} linked but not in the server`);
    roleFix.activeNoDiscord = activeNoDiscord; roleFix.notInServer = notInServer;
    const byRole = {};
    for (const a of adds) byRole[a.role] = (byRole[a.role] || 0) + 1;
    if (adds.length) console.log(`Role fix by role: ${JSON.stringify(byRole)}`);
    // Which plans those come from, and what roles those members DO have (to spot plan->role mismatches)
    const detail = {};
    for (const a of adds) {
      const d = (detail[a.role] ||= { plans: {}, hasRoles: {}, noRoles: 0 });
      d.plans[a.plan] = (d.plans[a.plan] || 0) + 1;
      if (!a.has?.length) d.noRoles++;
      if (a.conv) {
        d.converted = d.converted || { total: 0, paidAfterTrial: 0, pastDue: 0, autorenewOff: 0 };
        d.converted.total++; if (a.conv.paidAfter) d.converted.paidAfterTrial++; if (a.conv.pastDue) d.converted.pastDue++; if (!a.conv.autorenew) d.converted.autorenewOff++;
      }
      for (const r of a.has || []) d.hasRoles[r] = (d.hasRoles[r] || 0) + 1;
    }
    const top = (o, n) => Object.fromEntries(Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, n));
    for (const [role, d] of Object.entries(detail)) {
      console.log(`Role fix detail [${role}]: plans ${JSON.stringify(top(d.plans, 6))}; no roles at all ${d.noRoles}; roles they do have ${JSON.stringify(top(d.hasRoles, 8))}${d.converted ? `; trial ended: ${JSON.stringify(d.converted)}` : ""}`);
    }
  } catch (e) {
    roleFix.errors = [...errors, String(e.message || e).slice(0, 300)];
    console.error("Role fix failed:", e);
  } finally {
    roleFix.running = false;
    roleFix.lastRun = new Date().toISOString();
    roleFix.lastMode = mode;
    roleFix.durationS = Math.round((Date.now() - started) / 1000);
  }
  return { mode, adds: roleFix.adds.length, removes: roleFix.removes.length };
}

// First run 10 minutes after start (once the member list is built)
setTimeout(() => runRoleFix().catch((e) => console.error("Role fix failed:", e)), 10 * 60 * 1000);

// Between the hourly full refreshes, pick up new members, then run the fix
setInterval(async () => {
  if (roleFixMode() === "off") return;
  try { await refreshMemberIndex({ full: false }); } catch {}
  await runRoleFix().catch((e) => console.error("Role fix failed:", e));
}, ROLE_FIX_EVERY_MS);

function roleFixSummary(list) {
  const counts = {};
  for (const x of list) counts[x.role] = (counts[x.role] || 0) + 1;
  return counts;
}

app.get("/admin/role-fix/status", (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  const limit = Math.min(Number(req.query.limit) || 50, 1000);
  res.json({
    mode_setting: roleFixMode(), last_run: roleFix.lastRun, last_run_mode: roleFix.lastMode, running: roleFix.running,
    duration_s: roleFix.durationS, discord_list_mode: roleFix.listMode || null, linked_members: roleFix.checked,
    looked_up_last_run: roleFix.lookedUp ?? null, not_yet_checked: roleFix.notYetChecked ?? null,
    adds: roleFix.adds.length, adds_by_role: roleFixSummary(roleFix.adds),
    removes: roleFix.removes.length, removes_by_role: roleFixSummary(roleFix.removes),
    note: roleFix.note, errors: roleFix.errors,
    add_list: roleFix.adds.slice(0, limit), remove_list: roleFix.removes.slice(0, limit), skipped: roleFix.skipped.slice(0, limit),
  });
});

app.post("/admin/role-fix/run", async (req, res) => {
  if (!adminOk(req)) return res.status(401).json({ error: "unauthorized" });
  let body = {};
  try { body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : JSON.stringify(req.body || {})); } catch {}
  const forceMode = body.mode === "dry" ? "dry" : undefined;
  if (roleFix.running) return res.status(409).json({ error: "already running" });
  runRoleFix({ forceMode }).catch((e) => console.error("Role fix failed:", e));
  res.json({ started: true, mode: forceMode || roleFixMode(), check: "GET /admin/role-fix/status" });
});


app.listen(process.env.PORT || 3000);
