const { pool, withTransaction } = require("../src/config/database");
const {
  PriceDispatchGate,
} = require("../src/services/price-dispatch-gate.service");

async function main([command, ticket, owner, confirmation]) {
  const gate = new PriceDispatchGate(pool, withTransaction);
  if (command === "status" && !ticket) return gate.status();
  if (["close", "open"].includes(command) && !ticket)
    return gate.setClosed(command === "close");
  if (
    command === "retire" &&
    ticket &&
    owner &&
    confirmation === "--confirmed-worker-stopped"
  )
    return gate.retireStoppedWorkerTicket(ticket, owner);
  throw new Error(
    "Usage: price-dispatch-gate.js status|close|open|retire TICKET OWNER --confirmed-worker-stopped",
  );
}

main(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
