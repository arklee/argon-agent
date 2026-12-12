export default function activate({ gui }) {
	const entry = { id: "duplicate", component: () => "Must not mount" };
	gui.add("composer.action", entry);
	gui.add("composer.action", entry);
}
