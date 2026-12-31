export const probes = {
  probeAverage: {
    fr: 'Moyenne des sondes',
    en: 'Probe average',
    ja: 'センサーの測定値の平均',
  },
  probeAverageContributors: {
    fr: '{count} sondes contributrices',
    en: '{count} contributing probes',
    ja: '平均値の算出に使用したセンサー：{count}台',
  },
  probeChartSummary: {
    fr: 'Températures entre {min} et {max} sur la période.',
    en: 'Temperatures between {min} and {max} over the period.',
    ja: 'この期間の水温は{min}から{max}の範囲です。',
  },
  probeCombinedChartKeyboard: {
    fr: 'Flèches gauche et droite : parcourir les mesures. Plus et moins : zoomer. Glisser : sélectionner une période. Double-clic : revenir aux dernières 24 h.',
    en: 'Left and right arrows: browse measurements. Plus and minus: zoom. Drag: select a period. Double-click: return to the last 24 h.',
    ja: '左右の矢印キーで測定値を確認、＋／－キーで拡大や縮小、ドラッグで期間を選択、ダブルクリックで直近24時間に戻ります。',
  },
  probeElapsedDays: { fr: '{count} j', en: '{count} d', ja: '{count}日' },
  probeElapsedHours: { fr: '{count} h', en: '{count} h', ja: '{count}時間' },
  probeElapsedMinutes: {
    fr: '{count} min',
    en: '{count} min',
    ja: '{count}分',
  },
  probeInactive: { fr: 'inactive', en: 'inactive', ja: '無効' },
  probeIntervalMean: {
    fr: 'Moy.',
    en: 'Mean',
    ja: '平均',
  },
  probeLastReading: {
    fr: 'Dernière mesure reçue : {time} ({ago})',
    en: 'Last reading received: {time} ({ago})',
    ja: '最後に受信した測定値：{time}（{ago}）',
  },
  probeLatestInWindow: { fr: 'Dernière', en: 'Latest', ja: '最新' },
  probeLatestInterval: {
    fr: 'Dernière moyenne sur {minutes} min',
    en: 'Latest {minutes}-min mean',
    ja: '最新の{minutes}分間の平均値',
  },
  probeLegendProbe: {
    fr: 'Sonde',
    en: 'Probe',
    ja: 'センサー',
  },
  probeMonitoringError: {
    fr: 'Impossible de mettre à jour le statut des sondes. Le dernier statut connu est conservé.',
    en: 'The probe status could not be refreshed. The last known status is retained.',
    ja: 'センサーの状態を更新できませんでした。最後に確認できた状態を保持しています。',
  },
  probeMonitoringUnavailableTitle: {
    fr: 'Statut des sondes indisponible',
    en: 'Probe status unavailable',
    ja: 'センサーの状態を表示できません',
  },
  probeNeverSentReading: {
    fr: 'Les sondes n’ont encore envoyé aucune mesure.',
    en: 'The probes have not sent any reading yet.',
    ja: 'センサーからまだ測定値が届いていません。',
  },
  probeNoConnectedProbe: {
    fr: 'Aucune sonde connectée.',
    en: 'No connected probe.',
    ja: '接続中のセンサーはありません。',
  },
  probeNoReadings: {
    fr: 'Aucune mesure sur cette période',
    en: 'No readings in this period',
    ja: 'この期間の水温データはありません。',
  },
  probeNoRecentReading: {
    fr: 'Aucune mesure récente.',
    en: 'No recent readings.',
    ja: '最近の測定値はありません。',
  },
  probeNoRecentReadings: {
    fr: 'Les sondes ne transmettent plus de données.',
    en: 'The probes are no longer sending data.',
    ja: 'センサーからのデータ送信が止まっています。',
  },
  probeOmittedSeries: {
    fr: 'Séries non affichées : {count}',
    en: 'Series not shown: {count}',
    ja: '非表示の系列：{count}',
  },
  probePeriodCustom: {
    fr: 'Dates précises',
    en: 'Exact dates',
    ja: '日時を指定',
  },
  probePeriodLast30Days: {
    fr: '30 derniers jours',
    en: 'Last 30 days',
    ja: '直近30日間',
  },
  probePeriodLast7Days: {
    fr: '7 derniers jours',
    en: 'Last 7 days',
    ja: '直近7日間',
  },
  probePeriod_24h: { fr: '24 h', en: '24 h', ja: '24時間' },
  probePeriod_30d: { fr: '30 jours', en: '30 days', ja: '30日間' },
  probePeriod_7d: { fr: '7 jours', en: '7 days', ja: '7日間' },
  probeRangeApply: {
    fr: 'Afficher',
    en: 'Show',
    ja: '表示',
  },
  probeRangeEdit: {
    fr: 'Modifier la période : {range}',
    en: 'Change the period: {range}',
    ja: '表示期間を変更：{range}',
  },
  probeRangeEnd: {
    fr: 'Au',
    en: 'To',
    ja: '終了日時',
  },
  probeRangeInvalid: {
    fr: 'Choisissez une période de 30 minutes à 366 jours, sans date future.',
    en: 'Choose a period from 30 minutes to 366 days, with no future date.',
    ja: '未来の日時を含めず、30分以上366日以内の期間を指定してください。',
  },
  probeRangeReset: {
    fr: 'Dernières 24 h',
    en: 'Last 24 h',
    ja: '直近24時間',
  },
  probeRangeStart: {
    fr: 'Du',
    en: 'From',
    ja: '開始日時',
  },
  probeReadingAgo: {
    fr: 'il y a {duration}',
    en: '{duration} ago',
    ja: '{duration}前',
  },
  probeReadingsTitle: {
    fr: 'Mesures des sondes',
    en: 'Probe readings',
    ja: 'センサーの測定値',
  },
  probeSeriesToggle: {
    fr: 'Afficher ou masquer {probe}',
    en: 'Show or hide {probe}',
    ja: '{probe}の表示と非表示を切り替え',
  },
};
