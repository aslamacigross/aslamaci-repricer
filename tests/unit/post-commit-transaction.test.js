const test = require("node:test");
const assert = require("node:assert/strict");
const { transactionFor } = require("../../src/utils/transaction");

for (const failCleanup of [false, true]) {
  test(
    "rollback failure discards a broken client and preserves the " +
      (failCleanup ? "ticket" : "receipt") +
      " failure",
    async () => {
      const trace = [];
      const broken = new Error("socket gone");
      const source = new Error("initial failure");
      const run = transactionFor({
        async connect() {
          return {
            async query(command) {
              trace.push(command);
              if (command === "ROLLBACK") throw broken;
            },
            release(discard) {
              trace.push(discard === true ? "discard" : "return");
            },
          };
        },
      });
      await assert.rejects(
        run(
          async () => {
            if (!failCleanup) throw source;
          },
          (again) =>
            again(async () => {
              throw source;
            }),
        ),
        (error) => error === source,
      );
      assert.deepEqual(trace, [
        ...(failCleanup ? ["BEGIN", "COMMIT"] : []),
        "BEGIN",
        "ROLLBACK",
        "discard",
      ]);
    },
  );
}

test("a rolled-back statement timeout returns the checked-out client once", async () => {
  const trace = [];
  const run = transactionFor({
    connect: async () => ({
      query: async (command) => {
        trace.push(command);
      },
      release: (discard) => {
        trace.push(discard ? "discard" : "return");
      },
    }),
  });
  await assert.rejects(
    run(async () => {
      throw new Error("statement timeout");
    }),
    /statement timeout/,
  );
  assert.deepEqual(trace, ["BEGIN", "ROLLBACK", "return"]);
});
