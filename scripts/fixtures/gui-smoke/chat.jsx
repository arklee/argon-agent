import "@/index.css";
import { ChatView } from "@/components/ChatView";
import { ExtensionsSection } from "@/components/settings/ExtensionsSection";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useGlobalShortcuts } from "@/lib/shortcuts";
import { registerBuiltinSlots } from "@/slots/builtin";

registerBuiltinSlots();

export default function Chat({ session, bare }) {
	useGlobalShortcuts();
	return (
		<TooltipProvider>
			<Toaster position="top-center" />
			<div className="flex h-full">
				<ChatView session={session} />
				{bare && (
					<div id="extensions">
						<ExtensionsSection />
					</div>
				)}
			</div>
		</TooltipProvider>
	);
}
