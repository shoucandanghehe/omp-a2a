import { startHubServer } from "../src/hub/server";

const hub = await startHubServer({
	host: "127.0.0.1",
	port: Number(process.argv[2]),
	dataDir: process.argv[3],
});
process.on("SIGTERM", async () => {
	await hub.stop();
	process.exit(0);
});
console.log(hub.listenUrl);
