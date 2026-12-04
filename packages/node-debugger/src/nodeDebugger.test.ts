import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startNodeDebuggerHelper } from "./nodeDebugger";

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock("node:child_process", () => ({ fork }));
vi.mock("node:inspector", () => ({
	url: () => "ws://127.0.0.1:9229/test",
}));

class DebuggerChild extends EventEmitter {
	readonly pid = 1234;
	connected = true;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	disposeError: Error | undefined;
	exitOnDispose = true;
	exitOnKill = true;

	readonly send = vi.fn((message: { type: string }, callback?: (error: Error | null) => void) => {
		queueMicrotask(() => {
			if (message.type === "start") {
				this.emit("message", { type: "ready" });
			} else if (this.disposeError) {
				if (callback) callback(this.disposeError);
				else this.emit("error", this.disposeError);
			} else if (this.exitOnDispose) {
				this.exitCode = 0;
				this.emit("exit", 0, null);
			}
		});
		return true;
	});

	readonly kill = vi.fn((signal: NodeJS.Signals) => {
		if (this.exitOnKill || signal === "SIGKILL") {
			this.signalCode = signal;
			this.emit("exit", null, signal);
		}
		return true;
	});
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function startHelper(child: DebuggerChild) {
	fork.mockReturnValue(child);
	return startNodeDebuggerHelper({ parentServiceId: "test/service", parentProcessLabel: "Test service" });
}

describe("Node debugger helper shutdown", () => {
	it("shuts down gracefully without sending a signal", async () => {
		const child = new DebuggerChild();
		const helper = await startHelper(child);
		await helper.dispose();
		await expect(helper.closed).resolves.toEqual({ code: 0, signal: null });
		expect(child.kill).not.toHaveBeenCalled();
		await helper.dispose();
		expect(child.send.mock.calls.filter(([message]) => message.type === "dispose")).toHaveLength(1);
	});

	it("handles an IPC pipe closing after the connected check without crashing the parent", async () => {
		const child = new DebuggerChild();
		child.disposeError = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const helper = await startHelper(child);
		vi.useFakeTimers();

		const disposing = helper.dispose();
		await vi.advanceTimersByTimeAsync(5_000);
		await disposing;

		expect(errorLog).toHaveBeenCalledWith("[node-debugger] Could not send debugger shutdown request: write EPIPE");
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
		await expect(helper.closed).resolves.toEqual({ code: null, signal: "SIGTERM" });

		const replacement = await startHelper(new DebuggerChild());
		await replacement.dispose();
	});

	it("terminates an already disconnected helper without writing to IPC", async () => {
		const child = new DebuggerChild();
		const helper = await startHelper(child);
		child.connected = false;
		vi.useFakeTimers();

		const disposing = helper.dispose();
		await vi.advanceTimersByTimeAsync(5_000);
		await disposing;

		expect(child.send.mock.calls.map(([message]) => message.type)).toEqual(["start"]);
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
	});

	it("still force-kills a helper that ignores graceful shutdown and SIGTERM", async () => {
		const child = new DebuggerChild();
		child.exitOnDispose = false;
		child.exitOnKill = false;
		const helper = await startHelper(child);
		vi.useFakeTimers();

		const disposing = helper.dispose();
		await vi.advanceTimersByTimeAsync(7_000);
		await disposing;

		expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
	});
});
