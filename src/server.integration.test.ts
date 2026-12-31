import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import bcrypt from "bcryptjs";
import { SignJWT, decodeJwt } from "jose";

test("HTTP gateway authenticates, scopes writes and reports upstream failures honestly", async () => {
  const password = randomBytes(24).toString("hex");
  const secret = randomBytes(32).toString("hex");
  const syncSecret = randomBytes(32).toString("hex");
  const passwordHash = await bcrypt.hash(password, 4);
  let unavailable = false;
  let disabled = false;
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const backend = createServer(async (req, res) => {
    if(req.url !== "/api/action") assert.equal(req.headers["x-blake-sync-secret"], syncSecret);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ path: req.url!, body });
    res.setHeader("content-type", "application/json");
    if (unavailable) { res.statusCode = 503; res.end(JSON.stringify({ error: "private upstream detail" })); return; }
    if(req.url === "/api/action") {res.end(JSON.stringify({status:"success",value:{tokens:{token:"test-only"}}}));return;}
    if (req.url === "/workforce/accounts/start-session") { res.end(JSON.stringify({ started: true })); return; }
    if (req.url === "/workforce/accounts/authenticate" || req.url === "/workforce/accounts/provision-from-blake") res.end(JSON.stringify({ account: !disabled && body.email === "test@example.test" ? { id: "account-1", email: "test@example.test", passwordHash, name: "Test", role: "plumber", organisation: { id: "company-1", name: "Test", purchasePermission: "request" } } : null }));
    else if (req.url === "/workforce/push/register") res.end(JSON.stringify({ registered: true }));
    else if (req.url === "/workforce/push/unregister") res.end(JSON.stringify({ unregistered: true }));
    else if (req.url === "/workforce/mobile/jobs") res.end(JSON.stringify([{ id: "job-1", date: body.date, reference: "JB-TEST", customerPhone: "+44 1224 496001", site: "1 Test Street, Aberdeen, AB1 2CD", costCentres: ["Bathroom"], tasks: [{ id: "task-1", name: "Bathroom" }] }]));
    else if (req.url === "/workforce/mobile/directory/jobs") res.end(JSON.stringify({ jobs: [{ id: "job-closed", reference: "JB-CLOSED", title: "Repair", customer: "Customer", customerPhone: "+441234567890", site: "1 Test Street", status: "completed", archived: true, quotedSell: 999999, actualCost: 888888 }], cursor: "", isDone: true, privateLedger: "HIDDEN" }));
    else if (req.url === "/workforce/mobile/directory/job") res.end(JSON.stringify({ status: "completed", archived: true, job: { id: "job-closed", date: body.jobDate, reference: "JB-CLOSED", customer: "Customer", customerPhone: "+441234567890", site: "1 Test Street", scheduledTime: "No allocation", costCentres: ["Kitchen"], tasks: [{ id: "task-1", name: "Kitchen", totalCost: 999 }], notes: [], actualCost: 888888, invoiceId: "SECRET-INVOICE" } }));
    else if (req.url === "/workforce/mobile/variations") res.end(JSON.stringify({ variations: [] }));
    else if (req.url === "/workforce/mobile/variations/request") res.end(JSON.stringify({ id: "variation-1", reference: "VN-TEST" }));
    else if (req.url === "/workforce/mobile/purchase") res.end(JSON.stringify({ reference: "POR-TEST", status: "requested" }));
    else if (req.url?.startsWith("/workforce/mobile/work/") || req.url?.startsWith("/workforce/mobile/completions/")) res.end(JSON.stringify({id:"saved-record",active:false,status:"signed"}));
    else if(req.url==="/workforce/mobile/chat/records")res.end(JSON.stringify({records:[{id:"lead-1",kind:body.kind,reference:"LD-ONE",title:"Survey",customer:"Customer",site:"Site",status:"new",unread:0,totalCost:999999}],cursor:"",isDone:true}));
    else if(req.url==="/workforce/mobile/chat/record")res.end(JSON.stringify({messages:[{id:"entry-1",body:"Field note",author:"Chris",createdAt:1,mine:false,attachments:[{id:"file-1",name:"survey.pdf",mimeType:"application/pdf",sizeBytes:15,storageId:"DO-NOT-EXPOSE"}],privateOfficeNote:"HIDDEN"}],hasMore:false,latest:1,reference:"LD-ONE",title:"Survey",quotedSell:999999}));
    else if(req.url==="/workforce/mobile/chat/upload"||req.url==="/workforce/mobile/chat/file-access")res.end(JSON.stringify({id:"file-1",name:"survey.pdf",mimeType:"application/pdf",sizeBytes:15,storageId:"DO-NOT-EXPOSE"}));
    else if(req.url==="/workforce/mobile/chat/download"){res.setHeader("content-type","application/pdf");res.setHeader("content-disposition","attachment; filename=survey.pdf");res.end("%PDF-1.7\nfixture");}
    else if (req.url?.startsWith("/workforce/mobile/chat")) res.end(JSON.stringify({ messages: [], latest: 0 }));
    else if (req.url === "/workforce/mobile/time") res.end(JSON.stringify({ ok: true, status: "pending-office-review" }));
    else if (req.url === "/workforce/mobile/jobs/assign-self") res.end(JSON.stringify({id:"self-booking"}));
    else if (req.url === "/workforce/mobile/unscheduled/jobs") res.end(JSON.stringify({ jobs: [{ id: "job-1", reference: "JB-TEST" }], cursor: "next", isDone: true }));
    else if (req.url === "/workforce/mobile/unscheduled/tasks") res.end(JSON.stringify([{ id: "task-1", name: "Bathroom" }]));
    else if (req.url === "/workforce/mobile/unscheduled/work") res.end(JSON.stringify({ sessions: [], active: null }));
    else if (req.url === "/workforce/mobile/unscheduled/submit") res.end(JSON.stringify({ id: "saved-unscheduled", active: false, version: 1 }));
    else if (req.url === "/workforce/schedules") res.end(JSON.stringify({ imported: 0 }));
    else if (req.url === "/workforce/mobile/price-work") res.end(JSON.stringify({ employeeName: "Test", sites: [{ id: "site-1", title: "Rowett", reference: "JB-ROWETT" }], selectedJobId: body.jobId ?? null, items: [] }));
    else if (req.url === "/workforce/mobile/price-work/submit") res.end(JSON.stringify({ submissionId: "submission-1", reused: false }));
    else { res.statusCode = 400; res.end(JSON.stringify({ error: "Rejected test operation" })); }
  });
  backend.listen(0, "127.0.0.1"); await once(backend, "listening");
  const backendPort = (backend.address() as { port: number }).port;
  const reserve = createServer(); reserve.listen(0, "127.0.0.1"); await once(reserve, "listening");
  const port = (reserve.address() as { port: number }).port; await new Promise<void>(resolve => reserve.close(() => resolve()));
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { cwd: process.cwd(), env: { ...process.env, PORT: String(port), WORKFORCE_HOST: "127.0.0.1", WORKFORCE_DEMO_MODE: "false", WORKFORCE_ALLOWED_ORIGIN: "https://old.example.test, https://new.example.test", WORKFORCE_JWT_SECRET: secret, BLAKE_SYNC_SECRET: syncSecret, BLAKE_AUTH_URL: `http://127.0.0.1:${backendPort}`, BLAKE_TIME_CONFIRMATION_URL: `http://127.0.0.1:${backendPort}/workforce/time-confirmations`, BLAKE_WORKFORCE_STORE_URL: `http://127.0.0.1:${backendPort}` }, stdio: ["ignore", "pipe", "pipe"] });
  let gatewayLogs = ""; child.stdout?.on("data", data => { gatewayLogs += String(data); });
  const closed = once(child, "close");
  let startupError = ""; child.stderr?.on("data", data => { startupError += String(data); });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { ready = (await fetch(`${base}/health`)).ok; } catch { /* process starting */ }
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, `Gateway must start: ${startupError}`);
    const syncHeaders = { "content-type": "application/json", "x-blake-sync-secret": syncSecret };
    assert.equal((await fetch(`${base}/v1/integrations/blake/schedules`, { method: "POST", headers: syncHeaders, body: JSON.stringify({ jobs: [] }) })).status, 400);
    assert.equal((await fetch(`${base}/v1/integrations/blake/schedules`, { method: "POST", headers: syncHeaders, body: JSON.stringify({ companyId: "company-2", jobs: [] }) })).status, 200);
    assert.deepEqual(calls.find(call => call.path === "/workforce/schedules")!.body, { companyId: "company-2", jobs: [] });
    for (const origin of ["https://old.example.test", "https://new.example.test"]) {
      const preflight = await fetch(`${base}/v1/auth/sign-in`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
      const protectedJobs = await fetch(`${base}/v1/jobs?date=2026-09-08`, { headers: { origin } });
      assert.equal(protectedJobs.status, 401);
      assert.equal(protectedJobs.headers.get("access-control-allow-origin"), origin);
    }
    const untrustedOrigin = await fetch(`${base}/health`, { headers: { origin: "https://untrusted.example.test" } });
    assert.equal(untrustedOrigin.headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(`${base}/v1/jobs?date=2026-09-08`)).status, 401);
    const signIn = await fetch(`${base}/v1/auth/sign-in`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "test@example.test", password }) });
    assert.equal(signIn.status, 200);
    const session = await signIn.json() as { accessToken: string; refreshToken: string };
    const refreshClaims = decodeJwt(session.refreshToken);
    assert.equal(refreshClaims.tokenType, "refresh");
    assert.equal(refreshClaims.exp! - refreshClaims.iat!, 30 * 86400);
    const refresh = () => fetch(`${base}/v1/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: session.refreshToken }) });
    const renewed = await refresh();
    assert.equal(renewed.status, 200);
    const renewal = await renewed.json() as { accessToken: string; refreshToken?: string };
    assert.equal(decodeJwt(renewal.accessToken).tokenType, "access");
    assert.equal(renewal.refreshToken, undefined, "Renewal must not extend the original login window");
    const nearExpiry = Math.floor(Date.now() / 1000) + 120;
    const shortRefresh = await new SignJWT({ tokenType: "refresh", email: "test@example.test", organisationId: "company-1" }).setProtectedHeader({ alg: "HS256" }).setSubject("account-1").setExpirationTime(nearExpiry).sign(new TextEncoder().encode(secret));
    const capped = await fetch(`${base}/v1/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: shortRefresh }) });
    assert.equal(capped.status, 200);
    const cappedToken = (await capped.json() as { accessToken: string }).accessToken;
    assert.equal(decodeJwt(cappedToken).exp, nearExpiry);
    const { jwtVerify } = await import("jose");
    await assert.rejects(jwtVerify(cappedToken, new TextEncoder().encode(secret), { currentDate: new Date(nearExpiry * 1000) }), { code: "ERR_JWT_EXPIRED" });
    assert.equal((await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${session.refreshToken}` } })).status, 401);
    assert.equal((await fetch(`${base}/v1/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: session.accessToken }) })).status, 401);
    disabled = true;
    assert.equal((await refresh()).status, 401);
    disabled = false;
    const expiredRefresh = await new SignJWT({ tokenType: "refresh", email: "test@example.test", organisationId: "company-1" }).setProtectedHeader({ alg: "HS256" }).setSubject("account-1").setExpirationTime(Math.floor(Date.now() / 1000) - 1).sign(new TextEncoder().encode(secret));
    assert.equal((await fetch(`${base}/v1/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: expiredRefresh }) })).status, 401);
    const expiredAccess = await new SignJWT({ tokenType: "access", email: "expired-access@example.test", organisationId: "company-1" }).setProtectedHeader({ alg: "HS256" }).setSubject("account-1").setExpirationTime(Math.floor(Date.now() / 1000) - 1).sign(new TextEncoder().encode(secret));
    assert.equal((await fetch(`${base}/v1/jobs?date=2026-09-08`, { headers: { authorization: `Bearer ${expiredAccess}` } })).status, 401);
    const headers = { "content-type": "application/json", authorization: `Bearer ${session.accessToken}` };
    assert.equal((await fetch(`${base}/v1/record-chat/lead/lead-1`)).status,401);
    const recordList=await fetch(`${base}/v1/chat-records/lead?companyId=forged`,{headers});assert.equal(recordList.status,200);assert.equal(JSON.stringify(await recordList.json()).includes("999999"),false);
    const recordChat=await fetch(`${base}/v1/record-chat/lead/lead-1?companyId=forged`,{headers});assert.equal(recordChat.status,200);const chatBody=JSON.stringify(await recordChat.json());for(const secret of ["999999","DO-NOT-EXPOSE","HIDDEN"])assert.equal(chatBody.includes(secret),false);
    assert.deepEqual(calls.filter(c=>c.path==="/workforce/mobile/chat/record").at(-1)!.body,{accountId:"account-1",companyId:"company-1",kind:"lead",recordId:"lead-1"});
    const fileInput={fileName:"survey.pdf",mimeType:"application/pdf",base64:Buffer.from("%PDF-1.7\nfixture").toString("base64"),uploadKey:"upload-one"};
    assert.equal((await fetch(`${base}/v1/record-chat/lead/lead-1/files`,{method:"POST",headers,body:JSON.stringify({...fileInput,accountId:"forged"})})).status,400);
    const uploaded=await fetch(`${base}/v1/record-chat/lead/lead-1/files`,{method:"POST",headers,body:JSON.stringify(fileInput)});assert.equal(uploaded.status,201);assert.equal(JSON.stringify(await uploaded.json()).includes("storageId"),false);
    const sent=await fetch(`${base}/v1/record-chat/lead/lead-1/send`,{method:"POST",headers,body:JSON.stringify({body:"",requestId:"files-only",attachmentIds:["file-1","file-2"]})});assert.equal(sent.status,200);
    assert.deepEqual(calls.filter(c=>c.path==="/workforce/mobile/chat/record/send").at(-1)!.body,{accountId:"account-1",companyId:"company-1",kind:"lead",recordId:"lead-1",body:"",requestId:"files-only",attachmentIds:["file-1","file-2"]});
    const binary=await fetch(`${base}/v1/record-chat/lead/lead-1/files/file-1`,{headers});assert.equal(binary.status,200);assert.equal(await binary.text(),"%PDF-1.7\nfixture");assert.equal(binary.headers.get("cache-control"),"no-store");
    assert.equal((await fetch(`${base}/v1/record-chat/lead/lead-1/files/file-1/access`,{headers})).status,200);
    assert.equal((await fetch(`${base}/v1/record-chat/general/lead-1`,{headers})).status,400);
    for (const token of ["ExpoPushToken[audit-token]", "ExponentPushToken[audit-token]"]) {
      assert.equal((await fetch(`${base}/v1/push-tokens`, { method: "POST", headers, body: JSON.stringify({ token, platform: "ios", companyId: "forged", accountId: "forged" }) })).status, 200);
      assert.deepEqual(calls.filter(call => call.path === "/workforce/push/register").at(-1)!.body, { accountId: "account-1", companyId: "company-1", token, platform: "ios" });
      assert.equal((await fetch(`${base}/v1/push-tokens`, { method: "DELETE", headers, body: JSON.stringify({ token, companyId: "forged", accountId: "forged" }) })).status, 200);
      assert.deepEqual(calls.filter(call => call.path === "/workforce/push/unregister").at(-1)!.body, { accountId: "account-1", companyId: "company-1", token });
    }
    assert.equal((await fetch(`${base}/v1/push-tokens`, { method: "POST", headers, body: JSON.stringify({ token: "invalid", platform: "ios" }) })).status, 400);
    const variationUrl = `${base}/v1/jobs/job-1/variations`;
    const variation = { title: "Repair leak", scope: "Replace a leaking valve", jobDate: "2026-09-08",
      recipientEmail: "customer@example.test", expectedTerms: "Time and materials", key: "request-once" };
    assert.equal((await fetch(`${variationUrl}?date=2026-09-08`)).status, 401);
    assert.equal((await fetch(`${variationUrl}?date=2026-09-08&companyId=foreign`, { headers })).status, 200);
    assert.deepEqual(calls.at(-1)!.body, { accountId: "account-1", companyId: "company-1", jobId: "job-1", jobDate: "2026-09-08" });
    assert.equal((await fetch(variationUrl, { method: "POST", headers, body: JSON.stringify({ ...variation, scope: " " }) })).status, 400);
    const variationResponse = await fetch(variationUrl, { method: "POST", headers,
      body: JSON.stringify({ ...variation, accountId: "foreign", companyId: "foreign", jobId: "foreign" }) });
    assert.equal(variationResponse.status, 200);
    assert.deepEqual(await variationResponse.json(), { id: "variation-1", reference: "VN-TEST" });
    assert.deepEqual(calls.at(-1), { path: "/workforce/mobile/variations/request",
      body: { ...variation, accountId: "account-1", companyId: "company-1", jobId: "job-1" } });
    const legacyJobs = await fetch(`${base}/v1/jobs?date=2026-09-08`, { headers });
    assert.equal(legacyJobs.status, 200);
    assert.equal(calls.at(-1)!.body.includeActivities, undefined);
    const activityJobs = await fetch(`${base}/v1/jobs?date=2026-09-08&activities=1`, { headers });
    assert.equal(activityJobs.status, 200);
    assert.deepEqual(calls.at(-1)!.body, { accountId: "account-1", companyId: "company-1", date: "2026-09-08", includeActivities: true });
    assert.equal((await fetch(`${base}/v1/jobs/job-1?date=2026-09-08&activities=1`, { headers })).status, 200);
    assert.equal(calls.at(-1)!.body.includeActivities, true);
    const assignedJob = await fetch(`${base}/v1/jobs/job-1?date=2026-09-08`, { headers });
    assert.equal(assignedJob.status, 200);
    const contact = await assignedJob.json() as { customerPhone: string; site: string };
    assert.equal(contact.customerPhone, "+44 1224 496001");
    assert.equal(contact.site, "1 Test Street, Aberdeen, AB1 2CD");
    assert.equal(calls.at(-1)!.body.includeActivities, undefined);

    assert.equal((await fetch(`${base}/v1/unscheduled/jobs`)).status, 401);
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs?cursor=page`, { headers })).status, 200);
    assert.deepEqual(calls.find(call => call.path === "/workforce/mobile/unscheduled/jobs")!.body, { accountId: "account-1", companyId: "company-1", cursor: "page" });
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs?cursor=matching-page&search=${encodeURIComponent(" JB- 04584 ")}&companyId=foreign&accountId=foreign`, { headers })).status, 200);
    assert.deepEqual(calls.filter(call => call.path === "/workforce/mobile/unscheduled/jobs").at(-1)!.body, { accountId: "account-1", companyId: "company-1", cursor: "matching-page", search: "JB- 04584" });
    const catalogueCalls = calls.filter(call => call.path === "/workforce/mobile/unscheduled/jobs").length;
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs?search=${"x".repeat(201)}`, { headers })).status, 400);
    assert.equal(calls.filter(call => call.path === "/workforce/mobile/unscheduled/jobs").length, catalogueCalls);

    assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/tasks`, { headers })).status, 200);
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/work?date=2026-09-08`, { headers })).status, 200);
    const selfAssignment = { jobDate: "2026-09-08", taskId: "task-1", start: "08:00", finish: "10:00", key: "assign-self", accountId: "foreign", companyId: "foreign", engineerId: "foreign" };
    assert.equal((await fetch(`${base}/v1/jobs/job-1/assign-self`, {method:"POST",headers,body:JSON.stringify(selfAssignment)})).status,200);
    assert.deepEqual(calls.at(-1), {path:"/workforce/mobile/jobs/assign-self",body:{jobId:"job-1",accountId:"account-1",companyId:"company-1",jobDate:"2026-09-08",taskId:"task-1",start:"08:00",finish:"10:00",key:"assign-self"}});
    assert.equal((await fetch(`${base}/v1/jobs/job-1/assign-self`, {method:"POST",headers,body:JSON.stringify({...selfAssignment,finish:"07:00"})})).status,400);
    assert.equal((await fetch(`${base}/v1/jobs/job-1/assign-self`, {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(selfAssignment)})).status,401);
    const unscheduled = { jobDate: "2026-09-08", taskId: "task-1", key: "forgotten-time", start: "08:00", finish: "09:00", notes: "Extra visit", accountId: "foreign", companyId: "foreign" };
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/work/amend`, { method: "POST", headers, body: JSON.stringify(unscheduled) })).status, 200);
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/work/amend`, {method:"POST",headers,body:JSON.stringify({...unscheduled,legacyEntryId:"legacy-1",expectedVersion:2})})).status,200);
    assert.equal(calls.at(-1)!.body.legacyEntryId,"legacy-1");
    assert.equal(calls.at(-1)!.body.expectedVersion,2);

    const posted = calls.find(call => call.path === "/workforce/mobile/unscheduled/submit")!.body;
    assert.equal(posted.accountId, "account-1"); assert.equal(posted.companyId, "company-1"); assert.equal(posted.jobId, "job-1");
    assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/work/amend`, { method: "POST", headers, body: JSON.stringify({ ...unscheduled, notes: "" }) })).status, 400);
    const forwardedBefore = calls.filter(call => call.path === "/workforce/mobile/unscheduled/submit").length;
    for (const clock of ["", "abc", "24:00", "12:60", "8:00"]) {
      for (const field of ["start", "finish"]) assert.equal((await fetch(`${base}/v1/unscheduled/jobs/job-1/work/amend`, { method: "POST", headers, body: JSON.stringify({ ...unscheduled, [field]: clock }) })).status, 400);
    }
    assert.equal(calls.filter(call => call.path === "/workforce/mobile/unscheduled/submit").length, forwardedBefore);
    const jobs = await fetch(`${base}/v1/jobs?date=2026-09-08`, { headers });
    assert.equal(jobs.status, 200);
    assert.equal((await fetch(`${base}/v1/price-work`)).status, 401);
    const sites = await fetch(`${base}/v1/price-work`, { headers });
    assert.equal(sites.status, 200);
    assert.equal((await sites.json() as { sites: Array<{ id: string }> }).sites[0].id, "site-1");
    const priceList = await fetch(`${base}/v1/price-work?jobId=site-1&companyId=forged`, { headers });
    assert.equal(priceList.status, 200);
    const listArgs = calls.filter(call => call.path === "/workforce/mobile/price-work").at(-1)!.body;
    assert.deepEqual(listArgs, { accountId: "account-1", companyId: "company-1", jobId: "site-1" });
    const claim = { jobId: "site-1", requestId: "retry-claim", workDate: "2026-09-08", note: "", lines: [{ itemId: "item-1", expectedRevision: 1, amountPence: 60000 }], accountId: "forged", companyId: "forged" };
    assert.equal((await fetch(`${base}/v1/price-work/claims`, { method: "POST", headers, body: JSON.stringify(claim) })).status, 200);
    const claimArgs = calls.filter(call => call.path === "/workforce/mobile/price-work/submit").at(-1)!.body;
    assert.equal(claimArgs.accountId, "account-1"); assert.equal(claimArgs.companyId, "company-1");
    assert.equal(claimArgs.requestId, "retry-claim"); assert.equal((claimArgs.lines as Array<{ amountPence: number }>)[0].amountPence, 60000);
    assert.equal((await fetch(`${base}/v1/price-work/claims`, { method: "POST", headers, body: JSON.stringify({ ...claim, lines: [{ ...claim.lines[0], amountPence: -1 }] }) })).status, 400);
    const purchase = { jobDate: "2026-09-08", key: "retry-1", costCentre: "Bathroom", supplier: "Test supplier", description: "Test item", quantity: 1, cost: 10, companyId: "attack-company", accountId: "attack-account" };
    const post = await fetch(`${base}/v1/jobs/job-1/purchase-orders`, { method: "POST", headers, body: JSON.stringify(purchase) });
    assert.equal(post.status, 200); assert.deepEqual(await post.json(), { reference: "POR-TEST", status: "requested" });
    const forwarded = calls.filter(call => call.path === "/workforce/mobile/purchase").at(-1)!.body;
    assert.equal(forwarded.companyId, "company-1"); assert.equal(forwarded.accountId, "account-1"); assert.equal(forwarded.jobId, "job-1");
    const simplePO=await fetch(`${base}/v1/jobs/job-1/purchase-orders`,{method:"POST",headers,body:JSON.stringify({jobDate:"2026-09-08",key:"supplier-only",costCentre:"Bathroom",supplier:"Test supplier",referenceOnly:true})});
    assert.equal(simplePO.status,200);
    assert.equal(calls.filter(c=>c.path==="/workforce/mobile/purchase").at(-1)!.body.referenceOnly,true);
    for (const [route, input] of [
      ["work/start", {jobDate:"2026-09-09",taskId:"task-1",key:"start"}],
      ["work/stop", {sessionId:"visit-1",expectedVersion:1,key:"stop"}],
      ["work/pause", {sessionId:"visit-1",expectedVersion:1,key:"pause"}],
      ["work/resume", {sessionId:"visit-1",expectedVersion:2,key:"resume"}],
      ["work/amend", {jobDate:"2026-09-09",taskId:"task-1",sessionId:"visit-1",expectedVersion:2,key:"amend",start:"08:00",finish:"10:00",breakMinutes:15,reason:"Forgot to stop"}],
      ["completions/complete", {jobDate:"2026-09-09",taskIds:["task-1"],wholeJob:false,key:"complete",workSummary:"Done",unavailableReason:"Customer away"}],
    ] as const) {
      const write = await fetch(`${base}/v1/jobs/job-1/${route}`, {method:"POST",headers,body:JSON.stringify({...input,companyId:"forged",accountId:"forged",jobId:"forged"})});
      assert.equal(write.status,200);
      const sent=calls.filter(c=>c.path===`/workforce/mobile/${route}`).at(-1)!.body;
      assert.equal(sent.companyId,"company-1");assert.equal(sent.accountId,"account-1");
      assert.equal(sent.jobId,["work/stop","work/pause","work/resume"].includes(route)?undefined:"job-1");
      assert.equal((await fetch(`${base}/v1/jobs/job-1/${route}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(input)})).status,401);
    }
    const badAmend=await fetch(`${base}/v1/jobs/job-1/work/amend`,{method:"POST",headers,body:JSON.stringify({jobDate:"2026-09-09",taskId:"task-1",start:"08:00",finish:"09:00",notes:"",key:"empty"})});assert.equal(badAmend.status,200);
    const tooLong = await fetch(`${base}/v1/jobs/job-1/work/amend`,{method:"POST",headers,body:JSON.stringify({jobDate:"2026-09-09",taskId:"task-1",start:"08:00",finish:"09:00",notes:"x".repeat(501),key:"long"})}); assert.equal(tooLong.status,400);
    const breakPayload={jobDate:"2026-09-09",taskId:"task-1",start:"08:00",finish:"09:00",key:"break",notes:"Synthetic break"};
    for(const breakMinutes of [-1,0.5,1440]) {
      const before=calls.filter(c=>c.path==="/workforce/mobile/work/amend").length;
      assert.equal((await fetch(`${base}/v1/jobs/job-1/work/amend`,{method:"POST",headers,body:JSON.stringify({...breakPayload,breakMinutes})})).status,400);
      assert.equal(calls.filter(c=>c.path==="/workforce/mobile/work/amend").length,before);
    }
    assert.equal((await fetch(`${base}/v1/jobs/job-1/work/amend`,{method:"POST",headers,body:JSON.stringify({...breakPayload,breakMinutes:15})})).status,200);
    assert.equal(calls.filter(c=>c.path==="/workforce/mobile/work/amend").at(-1)!.body.breakMinutes,15);
    const oldForm = await fetch(`${base}/v1/jobs/job-1/stop-go`, { method: "POST", headers, body: JSON.stringify({ jobDate: "2026-09-08", gate: "Fake gate", answer: "pass" }) });
    assert.equal(oldForm.status, 409);
    const forged = await new SignJWT({ email: "test@example.test", organisationId: "company-1" }).setProtectedHeader({ alg: "HS256" }).setSubject("different-account").setExpirationTime("5m").sign(new TextEncoder().encode(secret));
    assert.equal((await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${forged}` } })).status, 401);
    assert.equal((await fetch(base + "/v1/chats?date=2026-11-18", { headers })).status, 200);
    assert.equal((await fetch(base + "/v1/jobs/job-1/chat?date=2026-11-18", { headers })).status, 200);
    const chat = await fetch(base + "/v1/jobs/job-1/chat/send", { method: "POST", headers,
      body: JSON.stringify({ jobDate: "2026-11-18", body: "Test chat", requestId: "message-1", accountId: "forged", companyId: "forged", jobId: "forged" }) });
    assert.equal(chat.status, 200);
    const savedChat = [...calls].reverse().find(call => call.path === "/workforce/mobile/chat/send")!.body;
    assert.equal(savedChat.accountId, "account-1");
    assert.equal(savedChat.companyId, "company-1");
    assert.equal(savedChat.jobId, "job-1");
    assert.equal((await fetch(base + "/v1/jobs/job-1/chat?date=2026-11-18")).status, 401);
    assert.equal((await fetch(base + "/v1/jobs/job-1/chat/send", { method: "POST", headers, body: JSON.stringify({ jobDate: "2026-11-18", body: "", requestId: "empty" }) })).status, 400);
    const catalogue = await fetch(`${base}/v1/all-jobs?companyId=forged&accountId=forged`, { headers });
    assert.equal(catalogue.status, 200);
    const catalogueBody = await catalogue.json();
    assert.equal(JSON.stringify(catalogueBody).includes("999999"), false);
    assert.equal(JSON.stringify(catalogueBody).includes("actualCost"), false);
    const dirCall = [...calls].reverse().find(call => call.path === "/workforce/mobile/directory/jobs")!;
    assert.equal(dirCall.body.accountId, "account-1"); assert.equal(dirCall.body.companyId, "company-1");
    const detail = await fetch(`${base}/v1/all-jobs/job-closed?date=2026-11-19`, { headers });
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.equal(JSON.stringify(detailBody).includes("totalCost"), false);
    assert.equal(JSON.stringify(detailBody).includes("SECRET-INVOICE"), false);
    assert.equal(detailBody.job.customerPhone, "+441234567890");
    assert.equal((await fetch(`${base}/v1/all-jobs`)).status, 401);
    const directoryPO = { jobDate: "2026-11-19", key: "directory-po", taskId: "task-1", costCentre: "Kitchen", supplier: "supplier-1" };
    assert.equal((await fetch(`${base}/v1/all-jobs/job-closed/purchase-orders`, { method: "POST", headers, body: JSON.stringify(directoryPO) })).status, 200);
    const poCall = [...calls].reverse().find(call => call.path === "/workforce/mobile/purchase")!;
    assert.equal(poCall.body.directory, true); assert.equal(poCall.body.referenceOnly, true); assert.equal(poCall.body.cost, 0);
    assert.equal((await fetch(`${base}/v1/all-jobs/job-closed/purchase-orders`, { method: "POST", headers, body: JSON.stringify({ ...directoryPO, cost: 100 }) })).status, 400);
    unavailable = true;
    const failed = await fetch(`${base}/v1/jobs?date=2026-09-08`, { headers });
    assert.equal(failed.status, 503); assert.ok(!(await failed.text()).includes("private upstream detail"));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit"); child.kill("SIGTERM"); await exited;
    }
    await closed;
    backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve()));
  }
  assert.ok(!gatewayLogs.includes("expired-access@example.test"), "Expired sessions must not dump JWT identity claims into logs");
  assert.ok(gatewayLogs.includes("Workforce request failed"), "Real upstream failures must remain logged");
});
