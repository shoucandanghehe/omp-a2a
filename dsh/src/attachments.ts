import type { Agent } from "@deepseek-ai/dsh-agent";
import type { FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { FileBlock, ImageBlock } from "@deepseek-ai/dsh-llm";
import {
	encodeBinaryPayload,
	validateAttachmentName,
} from "../../src/hub/payload";
import type { EncodedAttachment } from "../../src/hub/types";
import type { MessageAttachment } from "../../src/operations";

/** Resolve a name or ID only against attachments from this Agent's own context. */
export async function snapshotAttachments(
	agent: Agent,
	selectors: readonly string[],
	knownFiles: Iterable<FileAttachmentRef>,
	signal: AbortSignal,
): Promise<EncodedAttachment[]> {
	if (!selectors.length) return [];
	const store = agent.ctx.get("attachments");
	if (!store) throw new Error("DSH attachment storage is unavailable");
	const available: (FileBlock | ImageBlock)[] = [];
	for (const attachment of knownFiles)
		available.push({ type: "file", attachment });
	for (const message of [
		...agent.session.deriveMessages(),
		...agent.inbox.nextStep,
		...agent.inbox.nextTurn,
	]) {
		for (const block of message.content) {
			if (block.type === "file" || block.type === "image")
				available.push(block);
		}
	}
	const names = new Set<string>();
	const result: EncodedAttachment[] = [];
	for (const selector of selectors) {
		signal.throwIfAborted();
		const matches = available.filter(
			({ attachment }) =>
				attachment.attachmentId === selector || attachment.name === selector,
		);
		const block = matches[0];
		if (!block)
			throw new Error(`Attachment is not in this DSH session: ${selector}`);
		if (
			matches.some(
				({ attachment }) =>
					attachment.attachmentId !== block.attachment.attachmentId ||
					attachment.name !== block.attachment.name,
			)
		)
			throw new Error(
				`Attachment selector is ambiguous: ${selector}; use the attachment ID or unique name`,
			);
		const defaultName =
			block.type === "image"
				? `image.${block.attachment.mediaType.slice(6)}`
				: undefined;
		const name = validateAttachmentName(
			block.attachment.name ?? defaultName ?? "",
			names,
		);
		let bytes: Uint8Array;
		if (block.type === "image") {
			bytes = (await store.readImage(block.attachment, signal)).data;
		} else {
			const chunks: Uint8Array[] = [];
			for await (const chunk of store.readFileStream(block.attachment, signal))
				chunks.push(chunk);
			bytes = Buffer.concat(chunks);
		}
		signal.throwIfAborted();
		result.push({ name, payload: encodeBinaryPayload(Buffer.from(bytes)) });
	}
	return result;
}

export async function materializeAttachments(
	agent: Agent,
	attachments: readonly MessageAttachment[],
	signal: AbortSignal,
): Promise<FileAttachmentRef[]> {
	if (!attachments.length) return [];
	const store = agent.ctx.get("attachments");
	if (!store) throw new Error("DSH attachment storage is unavailable");
	const files: FileAttachmentRef[] = [];
	for (const { name, bytes } of attachments) {
		signal.throwIfAborted();
		files.push(
			await store.saveFileStream({
				name,
				signal,
				data: (async function* () {
					yield bytes;
				})(),
			}),
		);
	}
	signal.throwIfAborted();
	return files;
}
