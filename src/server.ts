import cors from "@fastify/cors";
import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { minutesFromClock } from "./clock.js";
import { downloadChatFile, downloadJobFile, JobFileError } from "./job-files.js";

type Role = "plumber" | "manager" | "office";
type PurchasePermission = "create" | "request";
type WorkforceUser = { loginSession?: string; id: string; email: string; passwordHash: string; name: string; role: Role; organisation: { id: string; name: string; purchasePermission: PurchasePermission } };
type WorkforceJob = { id: string; plumberId: string; date: string; reference: string; customer: string; customerPhone?: string; site: string; scheduledTime: string; costCentres: string[] };

const signInInput = z.object({ email: z.string().email(), password: z.string().min(1) });
const activityDayInput = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), activities: z.literal("1").optional() });
const dayInput = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const pushTokenInput = z.object({
  token: z.string().max(300).regex(/^(Exponent|Expo)PushToken\[[^\[\]\s]+\]$/),
  platform: z.enum(["ios", "android"]),
});
const jobDateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const purchaseOrderInput = z.object({ referenceOnly: z.boolean().optional(), jobDate: jobDateInput, key: z.string().min(1).max(200).optional(), taskId: z.string().optional(), costCentre: z.string().min(1), supplier: z.string().min(1), description: z.string().min(1).max(2000).default("Materials collection — details to follow"), quantity: z.number().positive().max(10000).default(1), cost: z.number().nonnegative().max(1000000).default(0), vatRate: z.number().optional() });
const directorySummary = z.object({ id: z.string(), reference: z.string(), title: z.string(), customer: z.string(), customerPhone: z.string().optional(), site: z.string(), status: z.string(), archived: z.boolean(), unread: z.number().int().min(0).max(100).optional() });
const directoryPage = z.object({ jobs: z.array(directorySummary), cursor: z.string(), isDone: z.boolean() });
const operationalDetail = z.object({ status: z.string(), archived: z.boolean(), job: z.object({ id: z.string(), date: z.string(), reference: z.string(), title: z.string().optional(), assignmentType: z.literal("job").optional(), customer: z.string(), customerPhone: z.string().optional(), site: z.string(), scheduledTime: z.string(), costCentres: z.array(z.string()), tasks: z.array(z.object({ id: z.string(), name: z.string() })), notes: z.array(z.object({ label: z.string(), text: z.string() })) }) });
const timeInput = z.object({ jobDate: jobDateInput, taskId: z.string().optional(), start: z.string().min(1), finish: z.string().min(1), breakMinutes: z.number().int().min(0).max(1439).optional(), note: z.string().max(500).optional() });
const stopGoInput = z.object({ jobDate: jobDateInput, gate: z.string().min(1), answer: z.enum(["pass", "stop"]), note: z.string().max(500).optional() });
const blakeScheduleInput = z.object({ companyId: z.string().min(1).max(100), jobs: z.array(z.object({ plumberEmail: z.string().email(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reference: z.string().min(1), customer: z.string().min(1), site: z.string().min(1), scheduledTime: z.string().min(1), costCentres: z.array(z.string().min(1)).min(1) })).max(500) });
const secret = new TextEncoder().encode(process.env.WORKFORCE_JWT_SECRET ?? "development-only-secret-change-before-deploy");
const demoMode = process.env.WORKFORCE_DEMO_MODE === "true";
const blakeSyncSecret = process.env.BLAKE_SYNC_SECRET;
const blakeTimeConfirmationUrl = process.env.BLAKE_TIME_CONFIRMATION_URL ?? "https://insightful-lark-403.eu-west-1.convex.site/workforce/time-confirmations";
const blakeWorkforceStoreUrl = process.env.BLAKE_WORKFORCE_STORE_URL ?? "https://insightful-lark-403.eu-west-1.convex.site";
const blakeAuthUrl = process.env.BLAKE_AUTH_URL ?? blakeWorkforceStoreUrl.replace(/\.convex\.site$/, ".convex.cloud");

const users: WorkforceUser[] = demoMode ? [{
  id: "workforce-user-demo", email: "plumber@example.test", passwordHash: bcrypt.hashSync("change-me", 12), name: "Demo Plumber", role: "plumber",
  organisation: { id: "ewg", name: "Errol Watson Group", purchasePermission: "create" },
}] : [];
const jobs: WorkforceJob[] = demoMode ? [{ id: "job-demo-1", plumberId: "workforce-user-demo", date: "2026-09-04", reference: "JB-DEMO-001", customer: "Demo customer", site: "12 Example Street", scheduledTime: "08:00", costCentres: ["Bathroom · Plumbing"] }] : [];

async function makeToken(user: WorkforceUser, tokenType: "access" | "refresh" = "access", expiresAt?: number) {
  const expiry = Math.min(Math.floor(Date.now() / 1000) + (tokenType === "refresh" ? 30 * 86400 : 8 * 3600), expiresAt ?? Infinity);
  return new SignJWT({ loginSession: user.loginSession, tokenType, role: user.role, organisationId: user.organisation.id, email: user.email }).setProtectedHeader({ alg: "HS256" }).setSubject(user.id).setIssuedAt().setExpirationTime(expiry).sign(secret);
}

async function tokenUser(token: string | undefined, tokenType: "access" | "refresh") {
  if (!token) throw new Error("UNAUTHENTICATED");
  const verified = await jwtVerify(token, secret, { algorithms: ["HS256"] });
  // Existing access tokens predate the explicit token type.
  if (verified.payload.tokenType !== tokenType && !(tokenType === "access" && verified.payload.tokenType === undefined)) throw new Error("UNAUTHENTICATED");
  const email = typeof verified.payload.email === "string" ? verified.payload.email : undefined;
  const accountId = verified.payload.sub;
  const companyId = verified.payload.organisationId;
  if (!email || !accountId || typeof companyId !== "string" || !companyId) throw new Error("UNAUTHENTICATED");
  const stored = await blakeStore<{ account: WorkforceUser | null }>("/workforce/accounts/authenticate", { email, accountId, companyId, ...(typeof verified.payload.loginSession === "string" ? { loginSessionHash: createHash("sha256").update(verified.payload.loginSession).digest("hex") } : {}) });
  if (!stored.account || stored.account.id !== verified.payload.sub || stored.account.organisation.id !== verified.payload.organisationId) throw new Error("UNAUTHENTICATED");
  return { user: { ...stored.account, loginSession: typeof verified.payload.loginSession === "string" ? verified.payload.loginSession : undefined }, expiresAt: verified.payload.exp };
}

async function currentUser(request: FastifyRequest) {
  return (await tokenUser(request.headers.authorization?.replace(/^Bearer\s+/i, ""), "access")).user;
}

function account(user: WorkforceUser) { return { user: { id: user.id, name: user.name, role: user.role }, organisation: { name: user.organisation.name, purchasePermission: user.organisation.purchasePermission } }; }

async function blakeStore<T>(path: string, body: unknown): Promise<T> {
  if (!blakeSyncSecret) throw new Error("BLAKE_STORE_NOT_CONFIGURED");
  const response = await fetch(`${blakeWorkforceStoreUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-blake-sync-secret": blakeSyncSecret }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: string } | null;
    throw new StoreError(response.status, response.status === 400 && error?.error ? error.error : "Blake is temporarily unavailable. Please try again.");
  }
  return await response.json() as T;
}


async function verifyBlakeCredentials(email: string, password: string) {
  const response = await fetch(`${blakeAuthUrl}/api/action`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      path: "auth:signIn",
      args: { provider: "password", params: { flow: "signIn", email: email.trim().toLowerCase(), password } },
      format: "json",
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error("BLAKE_AUTH_UNAVAILABLE");
  const result = await response.json().catch(() => null) as { status?: string; value?: { tokens?: { token?: string } | null } } | null;
  return result?.status === "success" && Boolean(result.value?.tokens?.token);
}

async function assignedJob(user: WorkforceUser, jobId: string, jobDate: string, includeActivities = false) {
  const jobs = await blakeStore<WorkforceJob[]>("/workforce/mobile/jobs", {
    ...actor(user),
    date: jobDate,
    ...(includeActivities ? { includeActivities: true } : {}),
  });
  return { job: jobs.find(job => job.id === jobId) ?? null };
}

class StoreError extends Error { constructor(public status: number, message: string) { super(message); } }
function actor(user: WorkforceUser) { return { accountId: user.id, companyId: user.organisation.id }; }
function failure(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof z.ZodError) return reply.code(400).send({ error: "Check the selected record, message and files." });
  const unauthorised = error instanceof Error && (error.message === "UNAUTHENTICATED" || ("code" in error && /^ERR_(JWT|JWS|JOSE)/.test(String(error.code))));
  if (unauthorised) return reply.code(401).send({ error: "Please sign in again." });
  request.log.error(error, "Workforce request failed");
  return reply.code(error instanceof StoreError && error.status === 400 ? 400 : 503).send({ error: error instanceof StoreError ? error.message : "Blake is temporarily unavailable. Please try again." });
}
const app = Fastify({ logger: true, bodyLimit: 15 * 1024 * 1024 });
const allowedWebOrigins = (process.env.WORKFORCE_ALLOWED_ORIGIN ?? "")
  .split(",").map(origin => origin.trim()).filter(Boolean);
await app.register(cors, { origin: allowedWebOrigins.includes("*") ? "*" : allowedWebOrigins.length ? allowedWebOrigins : false });

app.get("/", async () => ({ ok: true, service: "blake-workforce-api", mode: demoMode ? "demo" : "production" }));
app.get("/health", async () => ({
  ok: true,
  service: "blake-workforce-api",
  revision: "tenant-scoped-schedule-sync-v1",
  commit: process.env.RENDER_GIT_COMMIT ?? null,
  mode: demoMode ? "demo" : "production",
  blakeStoreHost: new URL(blakeWorkforceStoreUrl).host,
}));
app.post("/v1/integrations/blake/schedules", async (request, reply) => {
  if (!blakeSyncSecret || request.headers["x-blake-sync-secret"] !== blakeSyncSecret) return reply.code(401).send({ error: "Unauthorised schedule sync." });
  const parsed = blakeScheduleInput.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid schedule payload." });
  await blakeStore("/workforce/schedules", parsed.data);
  return { imported: parsed.data.jobs.length, skipped: 0 };
});
app.post("/v1/auth/sign-in", async (request, reply) => {
  const parsed = signInInput.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid email or password." });
  try {
    if (!await verifyBlakeCredentials(parsed.data.email, parsed.data.password)) {
      return reply.code(401).send({ error: "Invalid email or password." });
    }
    const stored = await blakeStore<{ account: WorkforceUser | null }>("/workforce/accounts/provision-from-blake", {
      email: parsed.data.email,
    });
    const user = stored.account;
    if (!user || !user.organisation.id) {
      return reply.code(403).send({ error: "You do not have Workforce access. Ask your Blake administrator to add you to staff." });
    }
    user.loginSession = randomBytes(32).toString("hex");
    await blakeStore("/workforce/accounts/start-session", { ...actor(user), loginSessionHash: createHash("sha256").update(user.loginSession).digest("hex") });
    return { ...account(user), accessToken: await makeToken(user), refreshToken: await makeToken(user, "refresh") };
  } catch (error) {
    request.log.error(error, "Workforce Blake sign-in failed");
    return reply.code(503).send({ error: "Blake is temporarily unavailable. Please try again." });
  }
});
app.post("/v1/auth/refresh", async (request, reply) => {
  const parsed = z.object({ refreshToken: z.string().min(1).max(4000) }).safeParse(request.body);
  if (!parsed.success) return reply.code(401).send({ error: "Please sign in again." });
  try {
    const { user, expiresAt } = await tokenUser(parsed.data.refreshToken, "refresh");
    if (!expiresAt) throw new Error("UNAUTHENTICATED");
    // Do not extend the original 30-day login window on every renewal.
    return { ...account(user), accessToken: await makeToken(user, "access", expiresAt) };
  } catch (error) {
    return failure(error, request, reply);
  }
});
const recordParams=z.object({kind:z.enum(["job","lead","quote"]),recordId:z.string().min(1).max(100)});
const chatAttachment=z.object({id:z.string(),name:z.string(),mimeType:z.string(),sizeBytes:z.number().int().positive().max(10*1024*1024)});
const fieldPage=z.object({messages:z.array(z.object({id:z.string(),body:z.string(),author:z.string(),createdAt:z.number(),mine:z.boolean(),attachments:z.array(chatAttachment).max(20)})).max(50),hasMore:z.boolean(),latest:z.number(),reference:z.string(),title:z.string()});
app.get("/v1/chat-records/:kind",async(request,reply)=>{try{
  const user=await currentUser(request),params=z.object({kind:z.enum(["lead","quote"])}).parse(request.params),input=z.object({cursor:z.string().max(4000).optional()}).parse(request.query);
  const view=z.object({records:z.array(z.object({id:z.string(),kind:z.enum(["lead","quote"]),reference:z.string(),title:z.string(),customer:z.string(),site:z.string(),status:z.string(),unread:z.number()})),cursor:z.string(),isDone:z.boolean()});
  return view.parse(await blakeStore("/workforce/mobile/chat/records",{...actor(user),...params,...input}));
}catch(error){return failure(error,request,reply);}});
app.get("/v1/record-chat/:kind/:recordId",async(request,reply)=>{try{
  const user=await currentUser(request),params=recordParams.parse(request.params),input=z.object({before:z.coerce.number().finite().positive().optional()}).parse(request.query);
  return fieldPage.parse(await blakeStore("/workforce/mobile/chat/record",{...actor(user),...params,...input}));
}catch(error){return failure(error,request,reply);}});
for(const route of ["send","read"] as const)app.post(`/v1/record-chat/:kind/:recordId/${route}`,async(request,reply)=>{try{
  const user=await currentUser(request),params=recordParams.parse(request.params);
  const input=(route==="send"?z.object({body:z.string().max(10000),requestId:z.string().min(1).max(100),attachmentIds:z.array(z.string().min(1).max(100)).max(20).optional()}).strict():z.object({through:z.number().finite().positive()}).strict()).parse(request.body);
  return {ok:true,result:await blakeStore(`/workforce/mobile/chat/record/${route}`,{...actor(user),...params,...input})};
}catch(error){return failure(error,request,reply);}});
app.post("/v1/record-chat/:kind/:recordId/files",{bodyLimit:15*1024*1024},async(request,reply)=>{try{
  const user=await currentUser(request),params=recordParams.parse(request.params);
  const input=z.object({fileName:z.string().min(1).max(255),mimeType:z.string().max(150),base64:z.string().min(1).max(14*1024*1024),uploadKey:z.string().min(1).max(100)}).strict().parse(request.body);
  return reply.code(201).send(chatAttachment.parse(await blakeStore("/workforce/mobile/chat/upload",{...actor(user),...params,...input})));
}catch(error){return failure(error,request,reply);}});
app.get("/v1/record-chat/:kind/:recordId/files/:fileId/access",async(request,reply)=>{try{const user=await currentUser(request),params=recordParams.extend({fileId:z.string().min(1).max(100)}).parse(request.params);return chatAttachment.parse(await blakeStore("/workforce/mobile/chat/file-access",{...actor(user),...params}));}catch(error){return failure(error,request,reply);}});
app.get("/v1/record-chat/:kind/:recordId/files/:fileId",async(request,reply)=>{reply.header("cache-control","no-store").header("x-content-type-options","nosniff");try{
  const user=await currentUser(request),params=recordParams.extend({fileId:z.string().min(1).max(100)}).parse(request.params);
  const file=await downloadChatFile(blakeWorkforceStoreUrl,blakeSyncSecret,{...actor(user),...params});
  return reply.header("content-type",file.mimeType).header("content-disposition",file.disposition).send(file.bytes);
}catch(error){if(error instanceof JobFileError)return reply.code(error.status).send({error:error.message});return failure(error,request,reply);}});
app.get("/v1/chats", async (request, reply) => {
  try {
    const input = dayInput.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Choose a valid date." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/chat/inbox", { ...actor(user), date: input.data.date });
  } catch (error) { return failure(error, request, reply); }
});
app.get("/v1/jobs/:jobId/chat", async (request, reply) => {
  try {
    const input = z.object({ date: jobDateInput, before: z.coerce.number().finite().positive().optional() }).safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Choose a valid visit date." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/chat", { ...actor(user), jobId: (request.params as { jobId: string }).jobId, jobDate: input.data.date, ...(input.data.before ? { before: input.data.before } : {}) });
  } catch (error) { return failure(error, request, reply); }
});
for (const route of ["send", "read"] as const) app.post(`/v1/jobs/:jobId/chat/${route}`, async (request, reply) => {
  try {
    const input = (route === "send"
      ? z.object({ jobDate: jobDateInput, body: z.string().trim().min(1).max(10000), requestId: z.string().min(1).max(100) })
      : z.object({ jobDate: jobDateInput, through: z.number().finite().positive() })).safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Check the visit date and message." });
    const user = await currentUser(request);
    const result = await blakeStore(`/workforce/mobile/chat/${route}`, { ...input.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId });
    return { ok: true, result };
  } catch (error) { return failure(error, request, reply); }
});
app.post("/v1/push-tokens", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = pushTokenInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid notification token." });
    const result = await blakeStore<{ registered: boolean }>("/workforce/push/register", {
      ...actor(user),
      ...parsed.data,
    });
    if (!result.registered) return reply.code(403).send({ error: "Workforce account unavailable." });
    return { registered: true };
  } catch (error) {
    return failure(error, request, reply);
  }
});
app.delete("/v1/push-tokens", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = pushTokenInput.pick({ token: true }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid notification token." });
    await blakeStore("/workforce/push/unregister", { ...actor(user), ...parsed.data });
    return { unregistered: true };
  } catch (error) {
    return failure(error, request, reply);
  }
});

app.get("/v1/me", async (request, reply) => {
  try { return account(await currentUser(request)); } catch (error) { return failure(error, request, reply); }
});
const priceWorkSiteInput = z.object({ jobId: z.string().min(1).optional() });
const priceWorkClaimInput = z.object({
  jobId: z.string().min(1), requestId: z.string().min(1).max(120),
  workDate: jobDateInput, note: z.string().max(1000).default(""),
  lines: z.array(z.object({ itemId: z.string().min(1), expectedRevision: z.number().int().nonnegative(), amountPence: z.number().int().positive() })).min(1).max(100),
});
app.get("/v1/price-work", async (request, reply) => {
  try {
    const parsed = priceWorkSiteInput.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Choose a valid site." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/price-work", { ...actor(user), ...parsed.data });
  } catch (error) { return failure(error, request, reply); }
});
app.post("/v1/price-work/claims", async (request, reply) => {
  try {
    const parsed = priceWorkClaimInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose priced work and enter a valid claim date." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/price-work/submit", { ...actor(user), ...parsed.data });
  } catch (error) { return failure(error, request, reply); }
});
const extraInput = z.object({jobId:z.string().min(1),plot:z.string().min(1).max(60),requestId:z.string().min(1).max(120),description:z.string().trim().min(1).max(500),workDate:jobDateInput,hoursHundredths:z.number().int().min(1).max(2400)});
app.get("/v1/price-work/extras",async(request,reply)=>{
  try{const parsed=z.object({jobId:z.string().min(1)}).safeParse(request.query);if(!parsed.success)return reply.code(400).send({error:"Choose a valid site."});const user=await currentUser(request);return await blakeStore("/workforce/mobile/price-work/extras",{...actor(user),...parsed.data});}
  catch(error){return failure(error,request,reply);}
});
app.post("/v1/price-work/extras",async(request,reply)=>{
  try{const parsed=extraInput.safeParse(request.body);if(!parsed.success)return reply.code(400).send({error:"Enter a plot, description, date and valid hours."});const user=await currentUser(request);return await blakeStore("/workforce/mobile/price-work/extras/submit",{...actor(user),...parsed.data});}
  catch(error){return failure(error,request,reply);}
});
app.get("/v1/unscheduled/jobs", async (request, reply) => {
  try {
    const input = z.object({ cursor: z.string().max(4000).optional(), search: z.string().trim().max(200).optional() }).safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Invalid page." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/unscheduled/jobs", { ...input.data, ...actor(user) });
  } catch (error) { return failure(error, request, reply); }
});
for (const route of ["tasks", "work"]) app.get(`/v1/unscheduled/jobs/:jobId/${route}`, async (request, reply) => {
  try {
    const input = route === "work" ? dayInput.safeParse(request.query) : z.object({}).safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Choose a valid date." });
    const user = await currentUser(request);
    return await blakeStore(`/workforce/mobile/unscheduled/${route}`, { ...actor(user), jobId: (request.params as { jobId: string }).jobId, ...(route === "work" ? { jobDate: (input.data as { date: string }).date } : {}) });
  } catch (error) { return failure(error, request, reply); }
});
app.post("/v1/unscheduled/jobs/:jobId/work/amend", async (request, reply) => {
  try {
    const clockInput = z.string().length(5).refine(value => minutesFromClock(value) !== null);
    const input = z.object({ jobDate: jobDateInput, taskId: z.string().min(1).max(100), key: z.string().min(1).max(200), start: clockInput, finish: clockInput, finishDate: jobDateInput.optional(), breakMinutes: z.number().int().min(0).max(1439).optional(), notes: z.string().trim().min(1).max(500), sessionId: z.string().min(1).max(100).optional(), legacyEntryId: z.string().min(1).max(100).optional(), expectedVersion: z.number().int().positive().optional() }).safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Enter a cost centre, start/end times and reason." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/unscheduled/submit", { ...input.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId });
  } catch (error) { return failure(error, request, reply); }
});
// Operational directory: identity always comes from the authenticated session.
app.get("/v1/all-jobs", async (request, reply) => {
  try {
    const input = z.object({ cursor: z.string().max(4000).optional(), chat: z.literal("1").optional() }).safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Invalid job page." });
    const user = await currentUser(request);
    return directoryPage.parse(await blakeStore("/workforce/mobile/directory/jobs", { ...actor(user), ...(input.data.cursor ? { cursor: input.data.cursor } : {}), ...(input.data.chat ? { includeUnread: true } : {}) }));
  } catch (error) { return failure(error, request, reply); }
});
app.get("/v1/all-jobs/:jobId", async (request, reply) => {
  try {
    const input = dayInput.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "Choose a valid work date." });
    const user = await currentUser(request);
    return operationalDetail.parse(await blakeStore("/workforce/mobile/directory/job", { ...actor(user), jobId: (request.params as { jobId: string }).jobId, jobDate: input.data.date }));
  } catch (error) { return failure(error, request, reply); }
});
app.post("/v1/all-jobs/:jobId/purchase-orders", async (request, reply) => {
  try {
    const input = z.object({ jobDate: jobDateInput, key: z.string().min(1).max(200), taskId: z.string().min(1), costCentre: z.string().min(1), supplier: z.string().min(1) }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Choose a supplier and job cost centre. Priced items are not accepted here." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/purchase", { ...input.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId, directory: true, referenceOnly: true, description: "Materials collection — details to follow", quantity: 1, cost: 0 });
  } catch (error) { return failure(error, request, reply); }
});

app.post("/v1/jobs/:jobId/assign-self", async (request, reply) => {
  try {
    const clockInput = z.string().length(5).refine(value => minutesFromClock(value) !== null);
    const parsed = z.object({ jobDate: jobDateInput, taskId: z.string().min(1).max(100), start: clockInput, finish: clockInput, key: z.string().min(1).max(200) }).refine(value => value.start < value.finish).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose a date, cost centre and valid start/end times." });
    const user = await currentUser(request);
    return await blakeStore("/workforce/mobile/jobs/assign-self", { ...parsed.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId });
  } catch (error) { return failure(error, request, reply); }
});
app.get("/v1/jobs", async (request, reply) => {
  try {
    const parsed = activityDayInput.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "A valid date is required." });
    const user = await currentUser(request);
    return await blakeStore<WorkforceJob[]>("/workforce/mobile/jobs", { ...actor(user), date: parsed.data.date, ...(parsed.data.activities === "1" ? { includeActivities: true } : {}) });
  } catch (error) {
    return failure(error, request, reply);
  }
});
app.get("/v1/jobs/:jobId", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const query = activityDayInput.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "A valid job date is required." });
    const result = await assignedJob(user, (request.params as { jobId: string }).jobId, query.data.date, query.data.activities === "1");
    return result.job ?? reply.code(404).send({ error: "Job not found." });
  } catch (error) { return failure(error, request, reply); }
});
app.get("/v1/jobs/:jobId/variations", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const query = dayInput.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Choose a valid visit date." });
    return await blakeStore("/workforce/mobile/variations", {
      ...actor(user), jobId: (request.params as { jobId: string }).jobId, jobDate: query.data.date,
    });
  } catch (error) { return failure(error, request, reply); }
});

const variationInput = z.object({
  jobDate: jobDateInput, title: z.string().trim().min(1).max(120),
  scope: z.string().trim().min(1).max(2000), recipientEmail: z.string().trim().email().max(254),
  expectedTerms: z.string().min(1).max(2000), key: z.string().min(1).max(200),
});
app.post("/v1/jobs/:jobId/variations", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const input = variationInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Check the variation scope, customer email and daywork terms." });
    return await blakeStore("/workforce/mobile/variations/request", {
      ...input.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId,
    });
  } catch (error) { return failure(error, request, reply); }
});

app.post("/v1/jobs/:jobId/purchase-orders", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = purchaseOrderInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter the purchase order details." });
    const jobId = (request.params as { jobId: string }).jobId;
    // Legacy builds have no retry identifier. Identical legacy requests resolve
    // to the same durable receipt instead of creating duplicate financials.
    const key = parsed.data.key ?? createHash("sha256").update(JSON.stringify({ ...parsed.data, jobId })).digest("hex");
    return await blakeStore("/workforce/mobile/purchase", { ...parsed.data, key, ...actor(user), jobId });
  } catch (error) { return failure(error, request, reply); }
});
app.post("/v1/jobs/:jobId/time-confirmations", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = timeInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Enter valid time details." });
    const result = await blakeStore("/workforce/mobile/time", { ...parsed.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId });
    return reply.code(201).send(result);
  } catch (error) { return failure(error, request, reply); }
});
const signatureInput = z.array(z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })).min(1).max(2500)).min(1).max(50).refine(strokes => strokes.reduce((n, s) => n + s.length, 0) <= 2500);
const workRoutes = {
  "work/start": z.object({ jobDate: jobDateInput, taskId: z.string().min(1), key: z.string().min(1).max(200) }),
  "work/stop": z.object({ sessionId: z.string().min(1), expectedVersion: z.number().int().positive(), key: z.string().min(1).max(200) }),
  "work/pause": z.object({ sessionId: z.string().min(1), expectedVersion: z.number().int().positive(), key: z.string().min(1).max(200) }),
  "work/resume": z.object({ sessionId: z.string().min(1), expectedVersion: z.number().int().positive(), key: z.string().min(1).max(200) }),
  "work/amend": z.object({ jobDate: jobDateInput, taskId: z.string().min(1), sessionId: z.string().optional(), expectedVersion: z.number().int().positive().optional(), key: z.string().min(1).max(200), start: z.string(), finish: z.string().optional(), finishDate: jobDateInput.optional(), breakMinutes: z.number().int().min(0).max(1439).optional(), notes: z.string().trim().max(500).optional(), reason: z.string().trim().max(500).optional(), legacyEntryId: z.string().min(1).optional() }),
  "completions/complete": z.object({ jobDate: jobDateInput, key: z.string().min(1).max(200), taskIds: z.array(z.string()).max(100), wholeJob: z.boolean(), workSummary: z.string().trim().min(1).max(2000), customerName: z.string().max(120).optional(), signature: signatureInput.optional(), consentAccepted: z.boolean().optional(), unavailableReason: z.string().max(500).optional() }),
  "completions/sign": z.object({ jobDate: jobDateInput, key: z.string().min(1).max(200), completionId: z.string().min(1), customerName: z.string().trim().min(1).max(120), signature: signatureInput, consentAccepted: z.boolean() }),
};
for (const route of ["work", "completions"]) app.get(`/v1/jobs/:jobId/${route}`, async (request, reply) => {
  try {
    const user = await currentUser(request);
    const query = dayInput.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Choose a valid visit date." });
    return await blakeStore(`/workforce/mobile/${route}`, { ...actor(user), jobId: (request.params as { jobId: string }).jobId, jobDate: query.data.date });
  } catch (error) { return failure(error, request, reply); }
});
for (const [route, validator] of Object.entries(workRoutes)) app.post(`/v1/jobs/:jobId/${route}`, async (request, reply) => {
  try {
    const user = await currentUser(request);
    const input = validator.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Check the visit or customer sign-off details." });
    return await blakeStore(`/workforce/mobile/${route}`, { ...input.data, ...actor(user), ...(["work/stop", "work/pause", "work/resume"].includes(route) ? {} : { jobId: (request.params as { jobId: string }).jobId }) });
  } catch (error) { return failure(error, request, reply); }
});

// Old hard-coded forms cannot satisfy the office-assigned template. Do not
// accept them or show a false saved/office-notified confirmation.
app.post("/v1/jobs/:jobId/stop-go", async (request, reply) => {
  try { await currentUser(request); return reply.code(409).send({ error: "Update Blake Workforce to complete the forms assigned by your office." }); }
  catch (error) { return failure(error, request, reply); }
});
app.get("/v1/jobs/:jobId/files/:documentId", async (request, reply) => {
  reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
  try {
    const user = await currentUser(request);
    const query = dayInput.safeParse(request.query);
    const params = z.object({ jobId: z.string().min(1).max(100), documentId: z.string().min(1).max(100) }).safeParse(request.params);
    if (!query.success || !params.success) return reply.code(400).send({ error: "A valid job, file and visit date are required." });
    const file = await downloadJobFile(blakeWorkforceStoreUrl, blakeSyncSecret, {
      ...actor(user), jobId: params.data.jobId, jobDate: query.data.date, documentId: params.data.documentId,
    });
    return reply.header("content-type", file.mimeType).header("content-disposition", file.disposition).send(file.bytes);
  } catch (error) {
    if (error instanceof JobFileError) return reply.code(error.status).send({ error: error.message });
    return failure(error, request, reply);
  }
});
for (const route of ["files", "forms"]) app.get(`/v1/jobs/:jobId/${route}`, async (request, reply) => {
  try {
    const user = await currentUser(request);
    const query = dayInput.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "A valid job date is required." });
    return await blakeStore(`/workforce/mobile/${route}`, { ...actor(user), jobId: (request.params as { jobId: string }).jobId, jobDate: query.data.date });
  } catch (error) { return failure(error, request, reply); }
});
const formInput = z.object({
  jobDate: jobDateInput, key: z.string().min(1).max(200), templateId: z.string().min(1),
  customerType: z.enum(["domestic", "landlord"]),
  answers: z.array(z.object({ questionId: z.string().min(1), value: z.string().max(2000) })).max(200),
  warning: z.object({ classification: z.enum(["immediately_dangerous", "at_risk"]), faultDescription: z.string().min(1).max(2000), remedialAction: z.string().max(2000).optional(), isolationStatus: z.enum(["isolated", "permission_refused", "not_required"]), customerNotified: z.boolean(), customerAcknowledged: z.boolean() }).optional(),
});
app.post("/v1/jobs/:jobId/forms", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = formInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Complete the form details." });
    return reply.code(201).send(await blakeStore("/workforce/mobile/forms/submit", { ...parsed.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId }));
  } catch (error) { return failure(error, request, reply); }
});
const fileInput = z.object({ jobDate: jobDateInput, fileName: z.string().min(1).max(180), mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"]), base64: z.string().min(1).max(14 * 1024 * 1024) });
app.post("/v1/jobs/:jobId/files", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = fileInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose a photo or PDF no larger than 10 MB." });
    return reply.code(201).send(await blakeStore("/workforce/mobile/files/upload", { ...parsed.data, ...actor(user), jobId: (request.params as { jobId: string }).jobId }));
  } catch (error) { return failure(error, request, reply); }
});
for (const [route, backend] of [["suppliers", "suppliers"], ["purchase-requests", "requests"]]) app.get(`/v1/${route}`, async (request, reply) => {
  try { const user = await currentUser(request); return await blakeStore(`/workforce/mobile/${backend}`, { ...actor(user), ...(route === "suppliers" ? {search: String((request.query as {search?:string}).search ?? "").slice(0,100)} : {}) }); }
  catch (error) { return failure(error, request, reply); }
});
app.post("/v1/purchase-requests/:requestId/review", async (request, reply) => {
  try {
    const user = await currentUser(request);
    const parsed = z.object({ decision: z.enum(["approved", "declined"]), reason: z.string().max(500).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Choose an approval decision." });
    return await blakeStore("/workforce/mobile/review", { ...parsed.data, ...actor(user), requestId: (request.params as { requestId: string }).requestId });
  } catch (error) { return failure(error, request, reply); }
});

if (!demoMode && !process.env.WORKFORCE_JWT_SECRET) throw new Error("WORKFORCE_JWT_SECRET must be set outside demo mode.");
await app.listen({ port: Number(process.env.PORT ?? 4100), host: process.env.WORKFORCE_HOST ?? "0.0.0.0" });
