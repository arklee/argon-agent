import type { SessionState } from "@argon/shared";
import { BookOpen, Paperclip, Plus, Slash } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ComposerMenuContext, type ComposerMenuHost, MenuRowText } from "@/gui/adapters/composer-menu";
import { shortcutLabels } from "@/lib/shortcuts";
import { useSlot } from "@/slots/hooks";
import { useApp } from "@/stores/app";

export interface ComposerAddMenuProps {
	session: SessionState;
	onAttachFiles: () => void;
	/** Put `/<name> ` at the start of the draft; an empty name opens command completion. */
	onInsertCommand: (name: string) => void;
	onFocusEditor: () => void;
}

/**
 * The composer's "+" menu: the host's rows (attach, skills, slash commands), then rows plugins add
 * through the `composer.menu` slot (Goal, Plan mode, third-party extensions).
 */
export function ComposerAddMenu({ session, onAttachFiles, onInsertCommand, onFocusEditor }: ComposerAddMenuProps) {
	const { t } = useTranslation();
	const hasSkills = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("sessions.skills"),
	);
	const pluginRows = useSlot("composer.menu", "session", session.sessionId);
	const host = useMemo<ComposerMenuHost>(() => ({ insertCommand: onInsertCommand }), [onInsertCommand]);

	const enabledSkills = (session.skills ?? []).filter((skill) => skill.enabled);
	const showSkills = hasSkills && enabledSkills.length > 0;

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon-sm"
					className="rounded-full text-muted-foreground"
					title={t("composer.addMenu")}
					aria-label={t("composer.addMenu")}
				>
					<Plus />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				side="top"
				className="w-auto min-w-60 max-w-96"
				// Every row acts on the draft, so typing should continue there rather than on the "+" button.
				onCloseAutoFocus={(e) => {
					e.preventDefault();
					onFocusEditor();
				}}
			>
				<ComposerMenuContext.Provider value={host}>
					<DropdownMenuItem onSelect={onAttachFiles}>
						<Paperclip />
						<MenuRowText label={t("composer.menu.attach")} />
						<DropdownMenuShortcut>{shortcutLabels.attach}</DropdownMenuShortcut>
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={() => onInsertCommand("")}>
						<Slash />
						<MenuRowText label={t("composer.menu.slashCommands")} />
						<DropdownMenuShortcut>/</DropdownMenuShortcut>
					</DropdownMenuItem>
					{showSkills && (
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>
								<BookOpen />
								<MenuRowText label={t("composer.menu.skills")} />
							</DropdownMenuSubTrigger>
							<DropdownMenuSubContent className="max-h-72 w-72 overflow-y-auto">
								{enabledSkills.map((skill) => (
									<DropdownMenuItem
										key={skill.path}
										title={skill.description || skill.name}
										onSelect={() => onInsertCommand(`skill:${skill.name}`)}
									>
										<div className="min-w-0 flex-1">
											<div className="truncate">{skill.name}</div>
											{skill.description && (
												<div className="truncate text-xs text-muted-foreground">{skill.description}</div>
											)}
										</div>
									</DropdownMenuItem>
								))}
							</DropdownMenuSubContent>
						</DropdownMenuSub>
					)}
					{pluginRows.length > 0 && (
						<>
							{/* A plugin row may render nothing; drop the separator when none do. */}
							<DropdownMenuSeparator className="[&:has(+[role=group]:empty)]:hidden" />
							<DropdownMenuGroup>
								{pluginRows.map((entry) => {
									const Component = entry.component;
									return <Component key={entry.id} session={session} />;
								})}
							</DropdownMenuGroup>
						</>
					)}
				</ComposerMenuContext.Provider>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
