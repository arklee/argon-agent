import type { BranchPoint } from "@argon/shared";
import { ChevronLeft, ChevronRight, GitFork, LocateFixed } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FileTag } from "@/components/Attachments";
import { SessionImages } from "@/components/Images";
import { CopyButton, IconAction, MessageEditor, Pencil } from "@/components/MessageActions";
import { extractLeadingFileRefs } from "@/lib/file-attachments";
import type { UserItem } from "@/lib/transcript/types";
import { getClient, useApp } from "@/stores/app";
import { useTrajectory } from "@/stores/trajectory";

export function UserMessage({ item, canEdit, branch }: { branch?: BranchPoint; item: UserItem; canEdit: boolean }) {
	const { t } = useTranslation();
	const editMessage = useApp((s) => s.editMessage);
	const sessionId = useApp((s) => s.activeSessionId);
	const hasTree =
		useApp((s) => s.connection?.status === "connected") && getClient().hasCapability("sessions.trajectory");
	const switchBranch = useApp((s) => s.switchBranch);
	const forkMessage = useApp((s) => s.forkMessage);
	const [editing, setEditing] = useState(false);
	if (editing) {
		return (
			<div className="flex justify-end">
				<MessageEditor
					initial={item.text}
					onCancel={() => setEditing(false)}
					onSubmit={async (text) => {
						await editMessage(item.id, text);
						setEditing(false);
					}}
				/>
			</div>
		);
	}
	const { refs, body } = extractLeadingFileRefs(item.text);
	return (
		<div className="group flex flex-col items-end">
			{item.imageCount > 0 && sessionId && (
				<SessionImages
					sessionId={sessionId}
					itemId={item.id}
					count={item.imageCount}
					className="mb-1.5 max-w-[85%] justify-end"
				/>
			)}
			{refs.length > 0 && (
				<div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5">
					{refs.map((ref, i) => (
						<FileTag
							// biome-ignore lint/suspicious/noArrayIndexKey: parsed header refs are positional and immutable per message
							key={`${ref.ref}-${i}`}
							name={ref.name}
							title={ref.ref}
							openTarget={ref.isDir ? undefined : ref.ref}
							isDir={ref.isDir}
						/>
					))}
				</div>
			)}
			{body && (
				<div className="max-w-[82%] select-text rounded-[20px] border border-border/40 bg-muted/80 px-4 py-2.5 leading-relaxed whitespace-pre-wrap wrap-anywhere">
					{body}
				</div>
			)}
			<div className="mt-1 flex items-center gap-1">
				{branch && sessionId && (
					<div className="flex items-center text-xs tabular-nums text-muted-foreground">
						<IconAction
							title={t("chat.previousBranch")}
							icon={ChevronLeft}
							disabled={!canEdit || branch.index === 0}
							onClick={() => void switchBranch(sessionId, item.id, -1)}
						/>
						{branch.index + 1} / {branch.count}
						<IconAction
							title={t("chat.nextBranch")}
							icon={ChevronRight}
							disabled={!canEdit || branch.index + 1 >= branch.count}
							onClick={() => void switchBranch(sessionId, item.id, 1)}
						/>
					</div>
				)}
				<div className="flex gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
					<CopyButton text={item.text} />
					{sessionId && hasTree && item.id !== "sending" && (
						<IconAction
							title={t("chat.locateInTree")}
							icon={LocateFixed}
							onClick={() => void useTrajectory.getState().locate(sessionId, item.id)}
						/>
					)}
					{sessionId && (
						<IconAction title={t("chat.fork")} icon={GitFork} onClick={() => void forkMessage(sessionId, item.id)} />
					)}
					<IconAction
						title={canEdit ? t("chat.editAndResend") : t("chat.waitForTurn")}
						icon={Pencil}
						disabled={!canEdit}
						onClick={() => setEditing(true)}
					/>
				</div>
			</div>
		</div>
	);
}
