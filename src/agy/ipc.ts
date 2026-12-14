export type DaemonHealthResponse = {
	ok: true;
	pid: number;
	conversationId: string;
	cwd: string;
	paused: boolean;
	rooms: Array<{
		room: string;
		state: "connected" | "connecting" | "reconnecting";
		self?: string;
		peers: string[];
	}>;
};

export type DaemonToolResponse = {
	text: string;
	isError?: boolean;
};

export type DrainContextRequest = {
	invocationNum?: number;
	lastUserInput?: string;
};

export type DrainContextResponse = {
	messages: string[];
};

export async function callDaemonJson<T>(
	socketPath: string,
	route: string,
	options: {
		method?: "GET" | "POST";
		body?: unknown;
		signal?: AbortSignal;
		timeoutMs?: number;
	} = {},
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? 20_000;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeoutSignal])
		: timeoutSignal;
	const method =
		options.method ?? (options.body === undefined ? "GET" : "POST");
	const init: RequestInit & { unix: string } = {
		method,
		unix: socketPath,
		signal,
		headers:
			options.body !== undefined
				? { "Content-Type": "application/json" }
				: undefined,
		body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
	};
	const response = await fetch(`http://localhost${route}`, init);
	const text = await response.text();
	if (!response.ok) {
		throw new Error(
			text || `A2A daemon request ${route} failed (${response.status})`,
		);
	}
	return JSON.parse(text) as T;
}

export async function probeDaemonHealth(
	socketPath: string,
	timeoutMs = 500,
): Promise<DaemonHealthResponse | null> {
	try {
		return await callDaemonJson<DaemonHealthResponse>(socketPath, "/health", {
			method: "GET",
			timeoutMs,
		});
	} catch {
		return null;
	}
}
