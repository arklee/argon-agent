import "@/index.css";
import { ChatView } from "@/components/ChatView";
import { ExtensionsSection } from "@/components/settings/ExtensionsSection";
import { TooltipProvider } from "@/components/ui/tooltip";
import { registerBuiltinSlots } from "@/slots/builtin";

registerBuiltinSlots();

export default function Chat({ session, bare }) {
	return (
		<TooltipProvider>
			<div className="flex h-screen">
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
