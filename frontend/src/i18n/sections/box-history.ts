export const boxHistory = {
  historyAcceptedReconstruction: {
    fr: 'Déplacement reconstitué via l’historique, durant la semaine du',
    en: 'Movement reconstructed from history, during the week of',
    ja: '履歴から再構成した移動の対象週：',
  },
  historyActorUnknown: {
    fr: 'Auteur non établi',
    en: 'Actor not established',
    ja: '実施者不明',
  },
  historyAssessment: {
    fr: 'Diagnostic de l’historique d’emplacement',
    en: 'Location history assessment',
    ja: '設置場所の履歴の確認結果',
  },
  historyBetweenRecords: {
    fr: 'Réalisé entre les relevés des semaines {from} et {to} de {year}.',
    en: 'Carried out between the records from weeks {from} and {to} of {year}.',
    ja: '{year}年第{from}週と第{to}週の測定記録の間に実施されました。',
  },
  historyBetweenRecordsAcrossYears: {
    fr: 'Réalisé entre le relevé de la semaine {from} de {fromYear} et celui de la semaine {to} de {toYear}.',
    en: 'Carried out between the record from week {from} of {fromYear} and the record from week {to} of {toYear}.',
    ja: '{fromYear}年第{from}週と{toYear}年第{to}週の測定記録の間に実施されました。',
  },
  historyCandidate: {
    fr: 'Transition historique à vérifier',
    en: 'Historical transition to review',
    ja: '要確認の設置期間の切り替わり',
  },
  historyDeactivation: {
    fr: 'Désactivation',
    en: 'Deactivation',
    ja: '無効化',
  },
  historyFailed: {
    fr: 'Historique unifié indisponible. Les relevés restent visibles, mais les événements du graphique sont incomplets. Réessayez le chargement.',
    en: 'Unified history unavailable. Records remain visible, but chart events are incomplete. Retry loading.',
    ja: '統合履歴を表示できません。測定記録は表示されますが、グラフのイベントは不完全です。再読み込みしてください。',
  },
  historyHistoricalMovement: {
    fr: 'Déplacement historique reconstruit',
    en: 'Reconstructed historical movement',
    ja: '履歴から再構成した移動',
  },
  historyInitialMeasurement: {
    fr: 'Nombre initial de polypes',
    en: 'Initial polyp count',
    ja: 'ポリプの初期数',
  },
  historyInitialObservedBy: {
    fr: 'Nombre initial de polypes observé par',
    en: 'Initial number of polyps observed by',
    ja: 'ポリプの初期数を観察した人',
  },
  historyIsoWeek: {
    fr: 'Semaine {week} de {year}',
    en: 'Week {week} of {year}',
    ja: '{year}年第{week}週',
  },
  historyLoading: {
    fr: 'Chargement de l’historique unifié… Les relevés restent visibles.',
    en: 'Loading unified history… Records remain visible.',
    ja: '統合履歴を読み込み中… 測定記録は引き続き表示されます。',
  },
  historyLocationEntry: {
    fr: 'Entrée en {zone}',
    en: 'Entry into {zone}',
    ja: '{zone}に設置',
  },
  historyLocationEvidence: {
    fr: 'Preuve de période d’emplacement',
    en: 'Location period evidence',
    ja: '設置期間の根拠',
  },
  historyLocationExit: {
    fr: 'Sortie de {zone}',
    en: 'Exit from {zone}',
    ja: '{zone}から撤去',
  },
  historyNoDestination: {
    fr: 'Sans emplacement de destination',
    en: 'No destination location',
    ja: '移動先の設置場所なし',
  },
  historyPotentialAfterRecord: {
    fr: 'Potentiellement réalisé après le relevé de la semaine {week} de {year} (d’après les données historiques).',
    en: 'Potentially carried out after the record from week {week} of {year} (based on historical data).',
    ja: '過去のデータから、{year}年第{week}週の測定記録より後に移動した可能性があります。',
  },
  historyPotentialMovement: {
    fr: 'Potentiel déplacement',
    en: 'Potential movement',
    ja: '移動の可能性あり',
  },
  historyPotentialUnordered: {
    fr: 'Moment du déplacement non établi (d’après les données historiques).',
    en: 'Movement timing not established (based on historical data).',
    ja: '過去のデータからは移動時期を特定できません。',
  },
  historyPrecision: {
    fr: 'Précision temporelle',
    en: 'Temporal precision',
    ja: '日時の精度',
  },
  historyReactivation: {
    fr: 'Réactivation',
    en: 'Reactivation',
    ja: '再有効化',
  },
  historyReasonCoexist: {
    fr: 'Une reconstitution et un déplacement enregistré représentent la même transition.',
    en: 'A reconstruction and a recorded movement represent the same transition.',
    ja: '同じ設置期間の切り替わりに、再構成した移動と移動記録の両方があります。',
  },
  historyReasonContinuity: {
    fr: 'La continuité des périodes n’est pas établie.',
    en: 'Period continuity is not established.',
    ja: '設置期間が連続しているか確認できません。',
  },
  historyReasonDestination: {
    fr: 'La période de destination ne couvre pas la semaine.',
    en: 'The destination period does not cover the week.',
    ja: '移動先の設置期間が対象週の全体をカバーしていません。',
  },
  historyReasonEnvironment: {
    fr: 'L’attribution de l’environnement des relevés n’est pas établie.',
    en: 'The environment attribution of the records is not established.',
    ja: '測定記録に対応する飼育環境を特定できません。',
  },
  historyReasonFuture: {
    fr: 'La frontière de période est dans le futur.',
    en: 'The period boundary is in the future.',
    ja: '設置期間の切り替わりが未来にあります。',
  },
  historyReasonHistorical: {
    fr: 'Une autre reconstitution est enregistrée cette semaine.',
    en: 'Another reconstruction is recorded in this week.',
    ja: 'この週には、すでに別の再構成結果が記録されています。',
  },
  historyReasonInvalid: {
    fr: 'Une période est invalide ou hors de la structure active.',
    en: 'A period is invalid or outside the active institution.',
    ja: '無効な設置期間、または現在の機関に属さない設置期間があります。',
  },
  historyReasonLifecycle: {
    fr: 'Un changement de statut est enregistré cette semaine.',
    en: 'A status change is recorded in this week.',
    ja: 'この週には、ステータスの変更が記録されています。',
  },
  historyReasonMissingLocations: {
    fr: 'Aucun historique d’emplacement n’est disponible.',
    en: 'No location history is available.',
    ja: '設置場所の履歴がありません。',
  },
  historyReasonMovement: {
    fr: 'Un déplacement est déjà enregistré cette semaine.',
    en: 'A movement is already recorded in this week.',
    ja: 'この週には、すでに移動記録があります。',
  },
  historyReasonMultiple: {
    fr: 'Plusieurs transitions de période concernent la même semaine.',
    en: 'Several period transitions fall in the same week.',
    ja: '同じ週に設置期間の切り替わりが複数あります。',
  },
  historyReasonOrigin: {
    fr: 'Le relevé source est hors de la période d’emplacement.',
    en: 'The source record falls outside the location period.',
    ja: '元の測定記録が設置期間外です。',
  },
  historyReasonPeriodLink: {
    fr: 'Un déplacement enregistré ne correspond pas aux périodes liées.',
    en: 'A recorded movement does not match its linked periods.',
    ja: '移動記録と、それに紐づく設置期間が一致しません。',
  },
  historyReasonReceiptAudit: {
    fr: 'L’audit de validation de la reconstitution n’est pas établi.',
    en: 'The reconstruction acceptance audit is not established.',
    ja: '再構成を承認した際の監査記録を確認できません。',
  },
  historyReasonReceiptChanged: {
    fr: 'Les sources ne correspondent plus à celles de la reconstitution acceptée.',
    en: 'The sources no longer match those of the accepted reconstruction.',
    ja: '現在の元データが、承認された再構成に使った元データと一致しません。',
  },
  historyReasonRecordWeek: {
    fr: 'La date d’un relevé ne correspond pas à sa semaine enregistrée.',
    en: 'A record date does not match its stored week.',
    ja: '測定記録の日付と、保存された週が一致しません。',
  },
  historyReasonRecords: {
    fr: 'Les relevés des semaines adjacentes sont absents ou ambigus.',
    en: 'Records for adjacent weeks are missing or ambiguous.',
    ja: '前後の週の測定記録がないか、どの記録か特定できません。',
  },
  historyReasonRepresentations: {
    fr: 'Plusieurs déplacements enregistrés représentent la même transition.',
    en: 'Several recorded movements represent the same transition.',
    ja: '同じ設置期間の切り替わりに対応する移動記録が複数あります。',
  },
  historyReasonSource: {
    fr: 'La provenance de l’emplacement source n’est pas établie.',
    en: 'The source location provenance is not established.',
    ja: '移動元の設置場所を裏づける根拠を確認できません。',
  },
  historyReasonUnknown: {
    fr: 'Une autre incertitude empêche le rapprochement. Consultez les sources techniques.',
    en: 'Another uncertainty prevents reconciliation. See the technical sources.',
    ja: '別の不確かな点があるため、記録を照合できません。技術資料を確認してください。',
  },
  historyReasonWholeWeek: {
    fr: 'Les périodes ne justifient pas des semaines complètes.',
    en: 'The periods do not support whole weeks.',
    ja: '設置期間が対象週の全体をカバーしていることを確認できません。',
  },
  historyReconstruction: {
    fr: 'Déplacement historique reconstitué',
    en: 'Reconstructed historical movement',
    ja: '履歴から再構成した移動',
  },
  historyReconstructionUnresolved: {
    fr: 'Rapprochement non résolu : cette transition n’est pas confirmée.',
    en: 'Reconciliation unresolved: this transition is not confirmed.',
    ja: '記録の照合では、この設置期間の切り替わりを確認できていません。',
  },
  historyRecordedViaPolypbase: {
    fr: 'Réalisé via POLYPBASE',
    en: 'Carried out via POLYPBASE',
    ja: 'POLYPBASEで実施',
  },
  historyStartingLocation: {
    fr: 'Emplacement de départ',
    en: 'Starting location',
    ja: '最初に確認できた設置場所',
  },
  historyUnresolved: {
    fr: 'Date non établie',
    en: 'Date not established',
    ja: '日付不明',
  },
  historyWeekOnly: {
    fr: 'Semaine connue, jour et heure non établis.',
    en: 'Week known; day and time not established.',
    ja: '週は判明していますが、日付と時刻は不明です。',
  },
};
