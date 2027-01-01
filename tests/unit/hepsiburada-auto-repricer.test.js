const test = require("node:test");
const assert = require("node:assert/strict");
const {
  HepsiburadaAutoRepricerService,
} = require("../../src/services/hepsiburada-auto-repricer.service");

function fixture({
  gatesOpen = true,
  actions: generatedActions,
  ...options
} = {}) {
  const applied = [];
  const approved = [];
  const requestedMarketplaces = [];
  const generatedInputs = [];
  const hbAction = {
    id: 1,
    marketplace: "HEPSIBURADA",
    barcode: "HB1",
    status: "PENDING",
  };
  const trendyolAction = {
    id: 2,
    marketplace: "TRENDYOL",
    barcode: "TY1",
    status: "PENDING",
  };
  const actionItems = generatedActions || [hbAction, trendyolAction];
  const service = new HepsiburadaAutoRepricerService({
    repricer: {
      globalSettings: async () => ({ dryRun: false, repricerEnabled: true }),
      generate: async (input) => {
        generatedInputs.push(input);
        return {
          processed: 2,
          created: 1,
          skipped: 0,
          items: actionItems,
        };
      },
    },
    actions: {
      openAutomationActions: async (marketplace) => {
        requestedMarketplaces.push(marketplace);
        return [];
      },
      get: async () => null,
    },
    products: {
      get: async (barcode, marketplace) => ({
        barcode,
        marketplace,
        settings: { mode: "AUTOMATIC", auto_update: true },
      }),
    },
    actionService: {
      approve: async (id) => approved.push(id),
    },
    hepsiburadaActionService: {
      apply: async (id) => applied.push(id),
    },
    hepsiburadaLearning: {
      verifyPendingActions: async () => ({ processed: 0 }),
    },
    hepsiburada: { livePriceUpdatesEnabled: () => gatesOpen },
    sleep: options.sleep,
    now: options.now,
    submissionIntervalMs: options.submissionIntervalMs,
    rateLimitCooldownMs: options.rateLimitCooldownMs,
  });
  return {
    service,
    applied,
    approved,
    requestedMarketplaces,
    generatedInputs,
    hbAction,
  };
}

test("HB otomatik job yalniz HEPSIBURADA aksiyonunu tuketir", async () => {
  const state = fixture();
  const result = await state.service.run();
  assert.equal(result.successful, 1);
  assert.deepEqual(state.approved, [1]);
  assert.deepEqual(state.applied, [1]);
  assert.deepEqual(state.requestedMarketplaces, ["HEPSIBURADA"]);
  assert.deepEqual(state.generatedInputs, [
    { source: "AUTO", marketplace: "HEPSIBURADA" },
  ]);
});

test("HB otomatik job mutasyon kapilari kapaliyken action uygulamaz", async () => {
  const state = fixture({ gatesOpen: false });
  const result = await state.service.run();
  assert.equal(result.successful, 0);
  assert.equal(result.metadata.mutationGatesOpen, false);
  assert.deepEqual(state.approved, []);
  assert.deepEqual(state.applied, []);
  assert.deepEqual(state.requestedMarketplaces, []);
});

test("HB otomatik job uygulama baslangiclarini pazar yeri hizinda araliklar", async () => {
  let now = 1000;
  const waits = [];
  const actions = [1, 2, 3].map((id) => ({
    id,
    marketplace: "HEPSIBURADA",
    barcode: `HB${id}`,
    status: "PENDING",
  }));
  const state = fixture({
    actions,
    submissionIntervalMs: 2000,
    now: () => now,
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });
  const result = await state.service.run();
  assert.deepEqual(state.applied, [1, 2, 3]);
  assert.deepEqual(waits, [2000, 2000]);
  assert.equal(result.metadata.attempted, 3);
  assert.equal(result.metadata.pacingWaitMs, 4000);
});

test("HB otomatik job eszamanli ikinci kosuyu atlar", async () => {
  let release;
  const state = fixture();
  state.service.hepsiburadaActionService.apply = async (id) => {
    state.applied.push(id);
    await new Promise((resolve) => {
      release = resolve;
    });
  };
  const first = state.service.run();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  const overlapping = await state.service.run();
  assert.equal(overlapping.metadata.overlapSkipped, true);
  assert.deepEqual(state.applied, [1]);
  release();
  await first;
});

test("HB otomatik job ilk 429 sonrasinda kalan aksiyonlari gondermez", async () => {
  let now = 1000;
  const actions = [1, 2, 3].map((id) => ({
    id,
    marketplace: "HEPSIBURADA",
    barcode: `HB${id}`,
    status: "PENDING",
  }));
  const state = fixture({
    actions,
    submissionIntervalMs: 0,
    rateLimitCooldownMs: 600000,
    now: () => now,
  });
  state.service.hepsiburadaActionService.apply = async (id) => {
    state.applied.push(id);
    const error = new Error("rate limited");
    error.status = 429;
    error.code = "HTTP_429";
    error.retryAfterMs = 90000;
    throw error;
  };
  const result = await state.service.run();
  assert.deepEqual(state.applied, [1]);
  assert.equal(result.failed, 1);
  assert.equal(result.metadata.rateLimited, true);
  assert.equal(result.metadata.retryAfterMs, 90000);
  now += 1000;
  const cooldown = await state.service.run();
  assert.equal(cooldown.metadata.rateLimitCooldown, true);
  assert.equal(cooldown.metadata.cooldownRemainingMs, 89000);
});

for (const code of [
  "HB_SUBMISSION_OUTCOME_UNKNOWN",
  "HB_SUBMISSION_PERSISTENCE_UNCERTAIN",
  "DUPLICATE_APPLY",
]) {
  test(`automatic job cannot terminalize uncertain submission: ${code}`, async () => {
    const f = fixture();
    let writes = 0;
    f.service.actions.get = async () => ({ id: 1, status: "SENDING" });
    f.service.actions.updateStatus = async () => {
      writes++;
    };
    f.service.hepsiburadaActionService.apply = async () => {
      const error = new Error(code);
      error.code = code;
      throw error;
    };
    await f.service.run();
    assert.equal(writes, 0);
  });
}

test("uncertain submission with provider 429 stops the remaining worker queue", async () => {
  const f = fixture({
    actions: [
      { id: 1, marketplace: "HEPSIBURADA", barcode: "HB1", status: "APPROVED" },
      { id: 3, marketplace: "HEPSIBURADA", barcode: "HB2", status: "APPROVED" },
    ],
  });
  let attempts = 0,
    writes = 0;
  f.service.actions.get = async () => ({ status: "SENDING" });
  f.service.actions.updateStatus = async () => {
    writes++;
  };
  f.service.hepsiburadaActionService.apply = async () => {
    attempts++;
    const e = new Error("unknown 429");
    e.code = "HB_SUBMISSION_OUTCOME_UNKNOWN";
    e.status = 429;
    e.retryAfterMs = 120000;
    throw e;
  };
  const result = await f.service.run();
  assert.equal(attempts, 1);
  assert.equal(writes, 0);
  assert.equal(result.metadata.rateLimited, true);
});

test("HB capacity deferral preserves approval and leaves remaining actions for a later run", async () => {
  const f = fixture({
    actions: [1, 2].map((id) => ({
      id,
      marketplace: "HEPSIBURADA",
      barcode: `HB${id}`,
      status: "APPROVED",
    })),
  });
  const details = {
    limit: 5,
    occupied: 5,
    pendingUploads: 0,
    unreconciledReservations: 5,
    unknownReservations: 5,
    cooldownMs: 0,
  };
  f.service.hepsiburadaActionService.apply = async (id) => {
    f.applied.push(id);
    throw Object.assign(new Error("capacity"), {
      code: "HB_UPLOAD_CAPACITY_DEFERRED",
      status: 429,
      retryAfterMs: 30000,
      details,
    });
  };
  f.service.actions.updateStatus = () => assert.fail("must preserve approval");
  const result = await f.service.run();
  assert.deepEqual(f.applied, [1]);
  assert.equal(result.failed, 0);
  assert.equal(result.metadata.capacityDeferred, true);
  assert.equal(result.metadata.retryAfterMs, 30000);
  assert.deepEqual(result.metadata.uploadCapacity, details);
});

// A new decision after expiry competes with older ordinary actions. The service
// may order the available work, but it must never manufacture an action.
function staged(id, barcode, floor = false, fields = {}) {
  return {
    id,
    marketplace: "HEPSIBURADA",
    barcode,
    source: "AUTO",
    status: "PENDING",
    action: floor ? "MIN_FIYATA_TOPARLA" : "FIYAT_ARTIR",
    old_price: floor ? "98.50" : "120.40",
    proposed_price: floor ? "100.00" : "125.32",
    min_price: "100.00",
    net_profit_before: "23.44",
    expires_at: new Date(900000),
    safety_checks: { safe: true, economicFingerprint: "snapshot-" + id },
    ...fields,
  };
}
function hbQueue() {
  const f = fixture({ actions: [], now: () => 10000, sleep: async () => {} });
  let used = 0;
  const ids = [];
  f.service.hepsiburadaActionService.apply = async (id) => {
    if (used >= 5)
      throw Object.assign(new Error("capacity"), {
        code: "HB_UPLOAD_CAPACITY_DEFERRED",
      });
    ++used;
    ids.push(id);
  };
  const cycle = async (open, fresh = []) => {
    f.service.actions.openAutomationActions = async () => open;
    f.service.repricer.generate = async () => ({
      processed: fresh.length,
      created: fresh.length,
      skipped: 0,
      items: fresh,
    });
    used = 0;
    ids.length = 0;
    const res = await f.service.run();
    assert.equal(res.successful, ids.length);
    assert.equal(res.failed, 0);
    return [...ids];
  };
  return { ...f, cycle };
}
const ordinary = (n = 1) =>
  Array.from({ length: 8 }, (_, i) => staged(i + n, "P" + i));
test("HB busy queue gives loss and oldest floor a turn, keeping three ordinary uploads", async () => {
  const f = hbQueue();
  const newer = [
    staged(11, "Actisoft", true),
    staged(12, "Obaçay", true),
    staged(13, "Obaçay2", true, { net_profit_before: "-140.00" }),
    staged(14, "Obaçay3", true),
  ];
  assert.deepEqual(await f.cycle(ordinary(), newer), [13, 1, 11, 2, 3]);
  const rebuilt = [
    staged(20, "A", true),
    staged(21, "Obaçay3", true),
    staged(22, "Obaçay", true),
  ];
  assert.deepEqual(await f.cycle(ordinary(30), rebuilt), [22, 30, 21, 31, 32]);
  assert.equal(newer[1].status, "PENDING");
});
test("HB empty side lends capacity, ordinary order unchanged and fresh approvals are required", async () => {
  const f = hbQueue();
  assert.deepEqual(await f.cycle(ordinary()), [1, 2, 3, 4, 5]);
  const many = ordinary(21).map((v) => staged(v.id, v.barcode, true));
  assert.deepEqual(await f.cycle([], many), [21, 22, 23, 24, 25]);
  assert.deepEqual(
    await f.cycle(ordinary(), [staged(70, "X", true)]),
    [70, 1, 2, 3, 4],
  );
  assert.ok(f.approved.includes(70));
});
test("HB waiting age is dropped on absence, restart and success. A conflicting price or foreign source cannot jump the queue", async () => {
  const f = hbQueue();
  const waiting = [
    staged(20, "B", true),
    staged(21, "C", true),
    staged(22, "D", true),
  ];
  await f.cycle(ordinary(), waiting);
  const invalid = [
    { marketplace: "TRENDYOL" },
    { source: "WEB" },
    { reverts_action_id: 9 },
    { old_price: 101 },
    { proposed_price: 101 },
    { expires_at: new Date(9999) },
    { safety_checks: null },
    { status: "SENDING" },
  ].map((fields, i) => staged(31 + i, "N" + i, true, fields));
  assert.deepEqual(await f.cycle(ordinary(), invalid), [1, 2, 3, 4, 5]);
  const fresh = [
    staged(40, "E", true),
    staged(41, "A", true),
    staged(42, "D", true),
  ];
  assert.deepEqual(await f.cycle(ordinary(), fresh), [40, 1, 41, 2, 3]);
  assert.deepEqual(await hbQueue().cycle(ordinary(), fresh), [40, 1, 41, 2, 3]);
  assert.deepEqual(
    await f.cycle(ordinary(), [
      staged(50, "B", true),
      staged(51, "C", true),
      staged(52, "D", true),
    ]),
    [52, 1, 50, 2, 3],
  );
});
test("HB MANUAL skips and duplicate listing work cannot crowd out the ordinary queue", async () => {
  const f = hbQueue();
  f.service.products.get = async (barcode) => ({
    settings: {
      mode: barcode === "M" ? "MANUAL" : "AUTOMATIC",
      auto_update: true,
    },
  });
  const dup = staged(22, "B", true);
  assert.deepEqual(
    await f.cycle(ordinary().concat(dup), [
      staged(21, "M", true, { net_profit_before: -3 }),
      dup,
      staged(23, "C", true),
    ]),
    [22, 1, 23, 2, 3],
  );
  assert.ok(!f.approved.includes(21));
});

test("HB a late pause or uncertain capacity never consumes another floor turn or sends again", async () => {
  for (const code of [
    "PRICE_DISPATCH_PAUSED",
    "HB_UPLOAD_CAPACITY_DEFERRED",
    "HTTP_429",
  ]) {
    const f = hbQueue();
    const tried = [];
    f.service.hepsiburadaActionService.apply = async (id) => {
      tried.push(id);
      throw Object.assign(new Error("hold"), { code });
    };
    f.service.repricer.generate = async () => ({
      created: 1,
      items: [staged(99, "NEG", true, { net_profit_before: -1 })],
    });
    f.service.actions.openAutomationActions = async () => ordinary();
    const r = await f.service.run();
    assert.equal(r.successful, 0);
    assert.equal(r.metadata.attempted, 1);
    assert.deepEqual(tried, [99]);
    if (code === "HTTP_429") {
      assert.equal(r.metadata.rateLimited, true);
      assert.equal((await f.service.run()).metadata.rateLimitCooldown, true);
      assert.deepEqual(tried, [99]);
    }
  }
});
