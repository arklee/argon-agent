import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

export function OfflineBanner({
	retryInMs,
	linkLost,
}: {
	retryInMs?: number;
	/** Desktop: main lost its link to the remote environment, with the bridge's reason. */
	linkLost?: { name: string; reason: string };
}) {
	const { t } = useTranslation();
	const [seconds, setSeconds] = useState(Math.ceil((retryInMs ?? 0) / 1000));
	useEffect(() => {
		if (retryInMs === undefined) return;
		const deadline = Date.now() + retryInMs;
		const timer = window.setInterval(() => setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000))), 250);
		return () => window.clearInterval(timer);
	}, [retryInMs]);
	return (
		<div role="status" className="border-b bg-amber-500/10 px-4 py-1.5 text-sm">
			{linkLost
				? t("connection.linkLost", linkLost)
				: retryInMs === undefined
					? t("connection.offline")
					: t("connection.offlineCountdown", { seconds })}
		</div>
	);
}
