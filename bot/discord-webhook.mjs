export async function sendWarReportWebhook(webhookUrl, warSummary) {
  if (!webhookUrl || !warSummary) return false;

  const {
    warUid,
    teamSize,
    clanName,
    clanTag,
    oppName,
    oppTag,
    clanStars,
    clanDest,
    oppStars,
    oppDest,
    clanBd,
    oppBd,
    rawResult,
    isPerfectTie,
  } = warSummary;

  let color = 0x94a3b8;
  let badge = 'WAR TERMINATA';
  if (rawResult === 'win') {
    color = 0x10b981;
    badge = 'VITTORIA NETTA';
  } else if (isPerfectTie) {
    color = 0xf59e0b;
    badge = 'PAREGGIO 100% (CONTATO SCONFITTA)';
  } else if (rawResult === 'tie') {
    color = 0xf59e0b;
    badge = 'PAREGGIO (CONTATO SCONFITTA)';
  } else if (rawResult === 'loss') {
    color = 0xef4444;
    badge = 'SCONFITTA';
  }

  const payload = {
    username: 'CoC War Atlas',
    embeds: [
      {
        title: `${badge} • ${teamSize}v${teamSize}`,
        description: `**${clanName}** (${clanTag}) vs **${oppName}** (${oppTag})`,
        color,
        fields: [
          {
            name: `${clanName}`,
            value: `★ **${clanStars}** • ${Number(clanDest).toFixed(1)}%\nBD: \`${clanBd || 'N/A'}\``,
            inline: true,
          },
          {
            name: `${oppName}`,
            value: `★ **${oppStars}** • ${Number(oppDest).toFixed(1)}%\nBD: \`${oppBd || 'N/A'}\``,
            inline: true,
          },
        ],
        footer: { text: `War UID: ${warUid} • Regular Matchmaking Only` },
        timestamp: new Date().toISOString(),
      },
    ],
  };

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch {
    return false;
  }
}
