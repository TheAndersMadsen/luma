// My Data, its overview, search, votes and the Memories dashboard over
// Cosmos's web plane, end to end through the BFF domain modules, against a
// fake Cosmos webapi. The domain modules import extensionless TypeScript
// siblings.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import test, { after } from "node:test";

/*
 * Cosmos owns every domain filter, count and grouping. Center makes one REST
 * call per read, carrying the wearer's identity, and never opens a gRPC
 * connection to count or filter events itself: the gRPC endpoint below counts
 * every connection and must stay at zero.
 */

const requests = [];
let answer = () => ({ status: 500, json: { error: "no answer configured" } });

const webapi = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    const request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: body ? JSON.parse(body) : undefined,
    };
    requests.push(request);
    const { status, json } = answer(request);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(json === undefined ? "" : JSON.stringify(json));
  });
});
await new Promise((resolve) => webapi.listen(0, "127.0.0.1", resolve));

let grpcConnections = 0;
const grpc = net.createServer((socket) => {
  grpcConnections += 1;
  socket.destroy();
});
await new Promise((resolve) => grpc.listen(0, "127.0.0.1", resolve));

process.env.COSMOS_WEBAPI_BASE_URL = `http://127.0.0.1:${webapi.address().port}`;
process.env.COSMOS_GRPC_ENDPOINT = `127.0.0.1:${grpc.address().port}`;
process.env.COSMOS_PRINCIPAL = "U:wearer-1";
process.env.COSMOS_EDGE_TOKEN = "edge-proof";
process.env.COSMOS_DEADLINE_MS = "3000";

const events = await import("../src/server/domain/events.ts");
const { setLogSinkForTests } = await import("../src/server/log.ts");
setLogSinkForTests(() => {});

after(() => {
  setLogSinkForTests(null);
  webapi.close();
  grpc.close();
});

function page(content, totalElements = content.length) {
  return {
    content,
    number: 0,
    size: 50,
    totalElements,
    totalPages: Math.ceil(totalElements / 50),
    last: totalElements <= 50,
    first: true,
    numberOfElements: content.length,
    empty: content.length === 0,
  };
}

const TRANSLATION = {
  uuid: "tr-1",
  userCreatedAt: "2024-10-13T15:52:00.000Z",
  data: {
    eventType: "humane.translation",
    eventData: { sourceLanguage: "English", targetLanguage: "Spanish" },
  },
};

const lastRequest = () => requests.at(-1);

test("a My Data page is asked of Cosmos by domain and read back verbatim", async () => {
  const sealed = { uuid: "s", userCreatedAt: "", data: { eventType: "humane.translation", eventData: {}, sealed: true } };
  answer = () => ({ status: 200, json: page([TRANSLATION, sealed], 120) });
  const result = await events.getMyData("TRANSLATION", { page: 1, size: 50 });

  const request = lastRequest();
  assert.equal(request.method, "GET");
  assert.equal(request.url, "/notable-events/mydata?page=1&size=50&domain=TRANSLATION");
  assert.equal(request.headers["x-forwarded-client-cert"], "U:wearer-1");
  assert.equal(request.headers["x-cosmos-edge-token"], "edge-proof");
  assert.equal(result.state, "live");
  assert.equal(result.data.totalElements, 120);
  assert.deepEqual(result.data.content[0], TRANSLATION);
  assert.match(result.degraded ?? "", /1 entry sealed/);
});

test("Ai Mic and Music are searched by Cosmos's recovered search, in the My Data row shape", async () => {
  const hit = {
    uuid: "q-1",
    userCreatedAt: "2025-02-11T22:57:00.000Z",
    data: { eventType: "humane.respond", eventData: { request: "How tall is the Eiffel Tower", response: "330 m." } },
  };
  answer = () => ({ status: 200, json: page([hit], 1) });
  const result = await events.searchMyData("AI_MIC", "eiffel & tower", { page: 0, size: 50 });

  const request = lastRequest();
  assert.equal(request.method, "GET");
  assert.equal(request.url, "/ai-bus/search?page=0&size=50&domain=AI_MIC&query=eiffel+%26+tower");
  assert.equal(request.headers["x-forwarded-client-cert"], "U:wearer-1");
  assert.equal(result.state, "live");
  assert.deepEqual(result.data.content, [hit]);
  assert.deepEqual([...events.MY_DATA_SEARCH_DOMAINS], ["AI_MIC", "MUSIC"]);

  answer = () => ({ status: 503, json: undefined });
  const outage = await events.searchMyData("MUSIC", "abba");
  assert.equal(outage.state, "degraded", "a search that did not run is not an empty result");
  assert.deepEqual(outage.data.content, []);
});

test("the overview is Cosmos's count from the wearer's own midnight", async () => {
  answer = () => ({
    status: 200,
    json: {
      todayStart: "2026-09-22T22:00:00.000Z",
      domains: [
        { domain: "AI_MIC", today: 2, total: 3000 },
        { domain: "CALL", today: 0, total: 4 },
        { domain: "MUSIC", today: 1, total: 12 },
        { domain: "TRANSLATION", today: 0, total: 2 },
        { domain: "SOMETHING_NEW", today: 9, total: 9 },
      ],
    },
  });
  const result = await events.getMyDataOverview("2026-09-23T00:00:00+02:00");
  assert.equal(
    lastRequest().url,
    "/notable-events/mydata/overview?todayStart=2026-09-22T22%3A00%3A00.000Z",
  );
  assert.equal(result.state, "live");
  assert.equal(result.degraded, undefined, "a total past a thousand is a count, not a floor");
  assert.deepEqual(result.data, [
    { key: "AI_MIC", label: "Ai Mic", href: "/my-data/ai-mic", today: 2, total: 3000 },
    { key: "CALL", label: "Calls", href: "/my-data/calls", today: 0, total: 4 },
    { key: "MUSIC", label: "Music", href: "/my-data/music", today: 1, total: 12 },
    { key: "TRANSLATION", label: "Translation", href: "/my-data/translation", today: 0, total: 2 },
  ]);

  await events.getMyDataOverview("not a date");
  assert.equal(lastRequest().url, "/notable-events/mydata/overview", "an unreadable midnight is not forwarded");
});

/*
 * The reasoning Cosmos kept for an Ai Mic answer. How reading it could go
 * wrong, written before the code:
 *
 * 1. The outline Cosmos puts on a row is dropped on the way through, so the
 *    row never offers its reasoning.
 * 2. The steps are asked for without the wearer's identity, or under an id
 *    that was not encoded and so names some other route.
 * 3. "None was kept" (Cosmos's 404: the setting was off, or the entry is
 *    gone) is reported as an outage, and the row says "try again" forever.
 * 4. An outage is reported as "none was kept", and reasoning that exists is
 *    silently hidden.
 * 5. A body that is not a saved run reaches the page.
 */
const SAVED_RUN = {
  steps: [
    { kind: "action", name: "web_search", source: "server", thought: "The band's history is on the web.", input: '{"query":"AC/DC band"}', text: "", elapsed_ms: 420 },
    { kind: "observation", name: "web_search", source: "server", thought: "", input: "", text: "AC/DC formed in Sydney in 1973.", elapsed_ms: 2100 },
    { kind: "answer", name: "Respond", source: "server", thought: "", input: "", text: "AC/DC are an Australian rock band.", elapsed_ms: 3900 },
  ],
  total_ms: 3900,
};

test("an Ai Mic row keeps the outline of the reasoning Cosmos saved for it", async () => {
  const outline = { steps: 3, tools: ["web_search"], totalMs: 3900 };
  const asked = {
    uuid: "q-2",
    userCreatedAt: "2026-12-12T09:00:00.000Z",
    data: {
      eventType: "humane.respond",
      eventData: { request: "Tell me about the AC/DC band", response: "AC/DC are an Australian rock band." },
      vote: null,
      trace: outline,
    },
  };
  const older = {
    uuid: "q-1",
    userCreatedAt: "2026-12-11T09:00:00.000Z",
    data: { eventType: "humane.respond", eventData: { request: "Hi", response: "Hello." }, vote: null },
  };
  answer = () => ({ status: 200, json: page([asked, older], 2) });
  const result = await events.getMyData("AI_MIC");

  assert.equal(result.state, "live");
  assert.deepEqual(result.data.content[0].data.trace, outline);
  assert.equal(result.data.content[1].data.trace, undefined, "a row with none claims none");

  answer = () => ({ status: 200, json: page([{ ...asked, data: { ...asked.data, trace: { steps: "three" } } }], 1) });
  const malformed = await events.getMyData("AI_MIC");
  assert.equal(malformed.state, "degraded", "an outline that is not one is not shown as one");
});

test("an answer's reasoning is read from Cosmos for the signed-in wearer", async () => {
  const withMeta = {
    ...SAVED_RUN,
    provider: "openai_compatible",
    model: "glm-5.4",
    effort: "medium",
    transport: "pin",
  };
  answer = () => ({ status: 200, json: withMeta });
  const result = await events.getEventTrace("q/2?x");

  const request = lastRequest();
  assert.equal(request.method, "GET");
  assert.equal(request.url, "/notable-events/event/q%2F2%3Fx/trace");
  assert.equal(request.headers["x-forwarded-client-cert"], "U:wearer-1");
  assert.equal(request.headers["x-cosmos-edge-token"], "edge-proof");
  assert.equal(result.state, "live");
  assert.deepEqual(result.data, withMeta);

  // Older saved traces without run metadata still parse cleanly.
  answer = () => ({ status: 200, json: SAVED_RUN });
  const legacy = await events.getEventTrace("q-legacy");
  assert.equal(legacy.state, "live");
  assert.deepEqual(legacy.data, SAVED_RUN);
});

test("no saved reasoning is an answer, and an outage is not that answer", async () => {
  answer = () => ({ status: 404, json: undefined });
  const none = await events.getEventTrace("q-1");
  assert.equal(none.state, "live", "Cosmos answered: it kept none for this entry");
  assert.equal(none.data, null);
  assert.equal(none.degraded, events.NO_REASONING_KEPT);

  answer = () => ({ status: 503, json: undefined });
  const outage = await events.getEventTrace("q-2");
  assert.equal(outage.state, "degraded");
  assert.equal(outage.data, null);
  assert.notEqual(outage.degraded, events.NO_REASONING_KEPT);

  answer = () => ({ status: 200, json: { steps: [{ kind: "thinking" }], total_ms: 1 } });
  const malformed = await events.getEventTrace("q-2");
  assert.equal(malformed.state, "degraded", "a body that is not a saved run is not rendered");
  assert.equal(malformed.data, null);
});

test("no My Data read opens a gRPC connection", () => {
  assert.equal(grpcConnections, 0);
});
