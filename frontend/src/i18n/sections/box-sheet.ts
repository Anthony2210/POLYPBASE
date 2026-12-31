export const boxSheet = {
  analysisTabChart: {
    fr: 'Graphique',
    en: 'Chart',
    ja: 'グラフ',
  },
  analysisTabDetails: {
    fr: 'Détails',
    en: 'Details',
    ja: '詳細',
  },
  analysisTabLineage: {
    fr: 'Parenté',
    en: 'Lineage',
    ja: '系譜',
  },
  boxCommentAuthorDate: {
    fr: '{name}, {date}',
    en: '{name}, {date}',
    ja: '{name}、{date}',
  },
  boxDetailsAllAuthors: {
    fr: 'Tous les auteurs',
    en: 'All authors',
    ja: 'すべての入力者',
  },
  boxDetailsAllEvents: {
    fr: 'Tous les événements',
    en: 'All events',
    ja: 'すべてのイベント',
  },
  boxDetailsCorrectMove: {
    fr: 'Corriger le déplacement',
    en: 'Correct the move',
    ja: '移動記録を修正',
  },
  boxDetailsEmpty: {
    fr: 'Aucun événement pour cette boîte.',
    en: 'No events for this box.',
    ja: 'この容器のイベントはありません。',
  },
  boxDetailsEvent: {
    fr: 'Événement',
    en: 'Event',
    ja: 'イベント',
  },
  boxDetailsHistoryLabel: {
    fr: 'Historique de la boîte',
    en: 'Box history',
    ja: '容器の履歴',
  },
  boxDetailsMovedTo: {
    fr: 'Déplacée vers {destination}',
    en: 'Moved to {destination}',
    ja: '{destination}へ移動',
  },
  boxDetailsMovesFailed: {
    fr: 'Impossible de charger l’historique des déplacements.',
    en: 'Could not load movement history.',
    ja: '移動履歴を読み込めませんでした。',
  },
  boxDetailsMovesFailedTitle: {
    fr: 'Déplacements indisponibles',
    en: 'Movements unavailable',
    ja: '移動履歴を利用できません',
  },
  boxDetailsMovesLoading: {
    fr: 'Chargement des déplacements…',
    en: 'Loading movements…',
    ja: '移動履歴を読み込み中…',
  },
  boxDetailsNoMatch: {
    fr: 'Aucun événement ne correspond à ces filtres.',
    en: 'No events match these filters.',
    ja: '条件に一致するイベントはありません。',
  },
  boxDetailsPlacedIn: {
    fr: 'Placée dans {destination}',
    en: 'Placed in {destination}',
    ja: '{destination}に設置',
  },
  boxDetailsSearchPlaceholder: {
    fr: 'Observation, emplacement ou code de boîte',
    en: 'Observation, location or box code',
    ja: '観察記録、設置場所、容器コード',
  },
  boxDetailsShowMore: {
    fr: 'Afficher {count} événements de plus',
    en: 'Show {count} more events',
    ja: 'さらに{count}件のイベントを表示',
  },
  boxDetailsShowMoreSingular: {
    fr: 'Afficher {count} événement de plus',
    en: 'Show {count} more event',
    ja: 'さらに{count}件のイベントを表示',
  },
  boxDetailsSubcultureFromDetails: {
    fr: '{count} polypes depuis {box}',
    en: '{count} polyps from {box}',
    ja: '{box}からポリプ{count}個',
  },
  boxDetailsSubcultureTo: {
    fr: '{count} polypes vers {box}',
    en: '{count} polyps to {box}',
    ja: '{box}にポリプ{count}個',
  },
  boxHeaderMoreActions: {
    fr: 'Plus d’actions',
    en: 'More actions',
    ja: 'その他の操作',
  },
  boxHeaderNoteShowLess: {
    fr: 'Voir moins',
    en: 'Show less',
    ja: '表示を減らす',
  },
  boxHeaderTemperature: {
    fr: 'Température (°C)',
    en: 'Temperature (°C)',
    ja: '温度（°C）',
  },
  boxHeaderTracking: {
    fr: 'Suivi',
    en: 'Tracking',
    ja: '管理',
  },
  boxHeaderTrackingActive: {
    fr: 'Actif',
    en: 'Active',
    ja: '有効',
  },
  boxHeaderTrackingEnd: {
    fr: 'Fin du suivi',
    en: 'Tracking end',
    ja: '管理終了日',
  },
  boxHeaderTrackingStart: {
    fr: 'Début du suivi',
    en: 'Tracking start',
    ja: '管理開始日',
  },
  boxInfoConflict: {
    fr: 'Ces informations ont été modifiées entre-temps. Vos saisies sont conservées : comparez-les aux valeurs actuelles avant d’enregistrer.',
    en: 'These details were changed in the meantime. Your entries are kept: compare them with the current values before saving.',
    ja: 'この情報はすでに変更されています。入力内容は保持されています。現在の値と比べてから保存してください。',
  },
  boxInfoCurrentValue: {
    fr: 'Valeur actuelle : {value}',
    en: 'Current value: {value}',
    ja: '現在の値：{value}',
  },
  boxInfoEditAction: {
    fr: 'Modifier les informations',
    en: 'Edit details',
    ja: '基本情報を編集',
  },
  boxInfoForbidden: {
    fr: 'Seul un administrateur peut modifier les informations de cette boîte. Merci de contacter un administrateur.',
    en: 'Only an administrator can edit the details of this box. Please contact your administrator.',
    ja: 'この容器の基本情報を編集できるのは管理者のみです。管理者にお問い合わせください。',
  },
  boxInfoNoNote: {
    fr: 'aucune note',
    en: 'no note',
    ja: 'メモなし',
  },
  boxInfoNoteInvalid: {
    fr: 'Cette note n’a pas été acceptée.',
    en: 'This note was not accepted.',
    ja: 'このメモは受け付けられませんでした。',
  },
  boxInfoTrackingStartAfterFirstRecord: {
    fr: 'Le début du suivi ne peut pas être après le premier relevé, du {date}.',
    en: 'The tracking start cannot be after the first record, on {date}.',
    ja: '管理開始日は初回測定記録の日（{date}）より後にできません。',
  },
  boxInfoTrackingStartAfterHistoricalMove: {
    fr: 'Le début du suivi ne peut pas être après la semaine d’un déplacement reconstitué, terminée le {date}.',
    en: 'The tracking start cannot be after the week of a reconstructed move, ending on {date}.',
    ja: '管理開始日は再構成された移動の週の最終日（{date}）より後にできません。',
  },
  boxInfoTrackingStartAfterMove: {
    fr: 'Le début du suivi ne peut pas être après le premier déplacement, du {date}.',
    en: 'The tracking start cannot be after the first move, on {date}.',
    ja: '管理開始日は最初の移動の日（{date}）より後にできません。',
  },
  boxInfoTrackingStartAfterTransplant: {
    fr: 'Le début du suivi ne peut pas être après un repiquage depuis cette boîte, le {date}.',
    en: 'The tracking start cannot be after a transplant from this box, on {date}.',
    ja: '管理開始日はこの容器からの移植の日（{date}）より後にできません。',
  },
  boxInfoTrackingStartFuture: {
    fr: 'Le début du suivi ne peut pas être dans le futur.',
    en: 'The tracking start cannot be in the future.',
    ja: '管理開始日に未来の日付は指定できません。',
  },
  boxInfoTrackingStartRequired: {
    fr: 'Une date enregistrée ne peut pas être effacée.',
    en: 'A recorded date cannot be cleared.',
    ja: '記録済みの日付は削除できません。',
  },
  boxInfoTrackingStartSetByTransplant: {
    fr: 'Fixé par le repiquage du {date}. Cette date n’est pas modifiable.',
    en: 'Set by the transplant on {date}. This date cannot be changed.',
    ja: '{date}の移植で決まった日付のため、変更できません。',
  },
  boxInfoTrackingStartSetByTransplantNoDate: {
    fr: 'Fixé par le repiquage d’origine. Cette date n’est pas modifiable.',
    en: 'Set by the original transplant. This date cannot be changed.',
    ja: '移植で決まった日付のため、変更できません。',
  },
  boxInfoTrackingStartUnknown: {
    fr: 'Date non renseignée. L’en-tête affiche le premier relevé, du {date}.',
    en: 'Not recorded. The header shows the first record date, {date}.',
    ja: '未記録です。見出しには初回測定記録の日付（{date}）を表示しています。',
  },
  boxInfoTrackingStartUnknownNoRecord: {
    fr: 'Date non renseignée. Aucun relevé n’est enregistré pour cette boîte.',
    en: 'Not recorded. This box has no record yet.',
    ja: '未記録です。この容器にはまだ測定記録がありません。',
  },
  boxInfoTransferred: {
    fr: 'Cette boîte a été transférée : ses informations ne sont plus modifiables.',
    en: 'This box was transferred, so its details can no longer be edited.',
    ja: 'この容器は移管済みのため、基本情報は編集できません。',
  },
  boxLastReadingEphyraeOne: {
    fr: '{count} éphyrule',
    en: '{count} ephyra',
    ja: 'エフィラ{count}個',
  },
  boxLastReadingPolypsOne: {
    fr: '{count} polype',
    en: '{count} polyp',
    ja: 'ポリプ{count}個',
  },
  boxLastReadingPreviousComment: {
    fr: 'Observation du relevé précédent',
    en: 'Observation from the previous record',
    ja: '前回の測定記録の観察記録',
  },
  boxModificationsEmpty: {
    fr: 'Aucune modification pour cette boîte.',
    en: 'No changes for this box.',
    ja: 'この容器の変更はありません。',
  },
  boxModificationsErrorTitle: {
    fr: 'Impossible de charger les modifications.',
    en: 'Unable to load changes.',
    ja: '変更を読み込めませんでした。',
  },
  boxModificationsRefreshing: {
    fr: 'Actualisation des modifications',
    en: 'Refreshing changes',
    ja: '変更を更新しています',
  },
  boxNotFound: {
    fr: 'Boîte introuvable',
    en: 'Box not found',
    ja: '容器が見つかりません',
  },
  boxNotFoundText: {
    fr: 'Cette boîte n’existe pas dans les données chargées.',
    en: 'This box does not exist in the loaded data.',
    ja: '読み込んだデータに、この容器は見つかりません。',
  },
  boxSalinityShort: {
    fr: 'Sal. boîte',
    en: 'Box sal.',
    ja: '容器内の塩分',
  },
  boxSheet: {
    fr: 'Fiche de la boîte',
    en: 'Box details',
    ja: '容器情報',
  },
  chartDeactivationOn: {
    fr: 'Désactivation du {date}',
    en: 'Deactivation on {date}',
    ja: '{date}の無効化',
  },
  chartEmpty: {
    fr: 'Aucun relevé sur cette période.',
    en: 'No records in this period.',
    ja: 'この期間の測定記録はありません。',
  },
  chartEndPeriod: {
    fr: 'Fin de la période affichée',
    en: 'End of displayed period',
    ja: '表示期間の終了日',
  },
  chartEphyraeCount: {
    fr: '{count} éphyrules',
    en: '{count} ephyrae',
    ja: 'エフィラ{count}個',
  },
  chartMissingReading: {
    fr: 'Période sans relevé',
    en: 'Period without records',
    ja: '測定記録のない期間',
  },
  chartMovePeriod: {
    fr: 'Déplacer la période affichée',
    en: 'Move displayed period',
    ja: '表示期間を移動',
  },
  chartMovementOn: {
    fr: 'Déplacement du {date}',
    en: 'Move on {date}',
    ja: '{date}の移動',
  },
  chartPeriodTo: {
    fr: 'au',
    en: 'to',
    ja: '～',
  },
  chartReactivationOn: {
    fr: 'Réactivation du {date}',
    en: 'Reactivation on {date}',
    ja: '{date}の再有効化',
  },
  chartStartPeriod: {
    fr: 'Début de la période affichée',
    en: 'Start of displayed period',
    ja: '表示期間の開始日',
  },
  chartSubcultureDaughter: {
    fr: '{count} vers {code}',
    en: '{count} to {code}',
    ja: '{code}へ{count}個',
  },
  chartSubcultureDaughterUnknown: {
    fr: 'Nombre inconnu vers {code}',
    en: 'Unknown count to {code}',
    ja: '{code}へ数不明',
  },
  chartSubcultureOn: {
    fr: 'Repiquage du {date}',
    en: 'Transplant on {date}',
    ja: '{date}の移植',
  },
  chartSubcultureRange: {
    fr: '{before} → {after} polypes',
    en: '{before} → {after} polyps',
    ja: 'ポリプ{before} → {after}個',
  },
  chartTotalPeriod: {
    fr: 'Période totale',
    en: 'Entire period',
    ja: '全期間',
  },
  confirmDetailTargetLocation: {
    fr: 'Nouvel emplacement',
    en: 'New location',
    ja: '新しい設置場所',
  },
  correctMeasurement: {
    fr: 'Modifier ce relevé',
    en: 'Modify this record',
    ja: 'この測定記録を修正',
  },
  familyAncestor: {
    fr: 'Ancêtre',
    en: 'Ancestor',
    ja: '祖先容器',
  },
  familyAverageTemperature: {
    fr: 'Température moy.',
    en: 'Avg. temperature',
    ja: '平均水温',
  },
  familyBoxShortcuts: {
    fr: 'Boîtes de la famille',
    en: 'Family boxes',
    ja: '家系の容器',
  },
  familyChartsFailed: {
    fr: 'Impossible de charger les graphiques de la famille.',
    en: 'Could not load the family charts.',
    ja: '家系のグラフを読み込めませんでした。',
  },
  familyChartsFailedTitle: {
    fr: 'Graphiques indisponibles',
    en: 'Charts unavailable',
    ja: 'グラフを表示できません',
  },
  familyCountUnknown: {
    fr: 'Nombre inconnu',
    en: 'Unknown count',
    ja: '数は不明',
  },
  familyCurrentBox: {
    fr: 'Boîte actuelle',
    en: 'Current box',
    ja: '現在の容器',
  },
  familyCurrentShort: {
    fr: 'Actuelle',
    en: 'Current',
    ja: '現在',
  },
  familyCurvesTitle: {
    fr: 'Courbes de la famille depuis le premier relevé de chaque boîte',
    en: 'Family curves from each box’s first record',
    ja: '各容器の初回測定記録からの家系の曲線',
  },
  familyDaughter: {
    fr: 'Fille',
    en: 'Daughter',
    ja: '子容器',
  },
  familyDescendant: {
    fr: 'Descendante',
    en: 'Descendant',
    ja: '子孫容器',
  },
  familyHeaderPair: {
    fr: '{first}, {second}',
    en: '{first}, {second}',
    ja: '{first}、{second}',
  },
  familyInactiveSince: {
    fr: 'inactive depuis le {date}',
    en: 'inactive since {date}',
    ja: '{date}から無効',
  },
  familyMeasure: {
    fr: 'Mesure',
    en: 'Measure',
    ja: '表示する値',
  },
  familyMonths: {
    fr: '{count} mois',
    en: '{count} mo',
    ja: '{count}か月',
  },
  familyMother: {
    fr: 'Mère',
    en: 'Mother',
    ja: '親容器',
  },
  familyMotherUnknown: {
    fr: 'Mère inconnue',
    en: 'Mother unknown',
    ja: '親容器は不明',
  },
  familyNoFamily: {
    fr: 'Aucune famille connue pour cette boîte',
    en: 'No known family for this box',
    ja: 'この容器の家系は不明です',
  },
  familyNoFamilyHint: {
    fr: 'Sa mère est inconnue et aucun repiquage n’est enregistré.',
    en: 'Its mother is unknown and no transplant is recorded.',
    ja: '親容器は不明で、移植の記録もありません。',
  },
  familyReceivedMany: {
    fr: '{count} polypes reçus le {date}',
    en: '{count} polyps received on {date}',
    ja: '{date}にポリプ{count}個を受け入れ',
  },
  familyReceivedOne: {
    fr: '1 polype reçu le {date}',
    en: '1 polyp received on {date}',
    ja: '{date}にポリプ1個を受け入れ',
  },
  familyRecoveredLink: {
    fr: 'Lien retrouvé et confirmé',
    en: 'Recovered and confirmed link',
    ja: '復元して確認したつながり',
  },
  familyRelative: {
    fr: 'Apparentée',
    en: 'Relative',
    ja: '同じ家系の容器',
  },
  familyShowRest: {
    fr: 'Afficher le reste de la famille ({count} boîtes)',
    en: 'Show the rest of the family ({count} boxes)',
    ja: '家系の残りを表示（{count}容器）',
  },
  familyShowRestOne: {
    fr: 'Afficher le reste de la famille (1 boîte)',
    en: 'Show the rest of the family (1 box)',
    ja: '家系の残りを表示（1容器）',
  },
  familySister: {
    fr: 'Sœur',
    en: 'Sister',
    ja: '姉妹容器',
  },
  familyTemperatureUnknown: {
    fr: 'Inconnue',
    en: 'Unknown',
    ja: '不明',
  },
  familyTransplantedOn: {
    fr: 'Repiquée le {date}',
    en: 'Transplanted on {date}',
    ja: '{date}に移植',
  },
  familyTruncated: {
    fr: 'La famille est très grande. Seuls les {count} premiers éléments sont affichés.',
    en: 'This family is very large. Only the first {count} items are displayed.',
    ja: '家系が大きいため、最初の{count}件のみ表示しています。',
  },
  familyViewCards: {
    fr: 'Un graphique par boîte',
    en: 'One chart per box',
    ja: '容器ごとのグラフ',
  },
  familyViewCardsShort: {
    fr: 'Par boîte',
    en: 'Per box',
    ja: '容器ごと',
  },
  familyViewCurves: {
    fr: 'Courbes superposées',
    en: 'Overlaid curves',
    ja: '重ね合わせた曲線',
  },
  familyViewCurvesShort: {
    fr: 'Superposées',
    en: 'Overlaid',
    ja: '重ね合わせ',
  },
  familyViewLabel: {
    fr: 'Affichage de la parenté',
    en: 'Lineage view',
    ja: '系譜の表示',
  },
  firstMeasurementOn: {
    fr: 'Premier relevé',
    en: 'First record',
    ja: '初回測定記録',
  },
  historicalTemperatureFailed: {
    fr: 'Températures historiques indisponibles.',
    en: 'Temperature history unavailable.',
    ja: '過去の水温データを取得できません。',
  },
  historicalTemperatureLoading: {
    fr: 'Chargement des températures historiques...',
    en: 'Loading temperature history…',
    ja: '過去の水温データを読み込み中…',
  },
  historicalTemperaturePeriod: {
    fr: 'Mesuré pour la période :',
    en: 'Measured for the period:',
    ja: '測定対象期間：',
  },
  historicalTemperatureWeek: {
    fr: 'Semaine',
    en: 'Week',
    ja: '週',
  },
  historyEnteredBy: {
    fr: 'Saisi par',
    en: 'Entered by',
    ja: '入力者',
  },
  historyYearFilter: {
    fr: 'Année',
    en: 'Year',
    ja: '年',
  },
  holdToSave: {
    fr: 'Maintenir pour enregistrer',
    en: 'Hold to save',
    ja: '長押しして保存',
  },
  holdToUpdate: {
    fr: 'Maintenir pour modifier',
    en: 'Hold to update',
    ja: '長押しして更新',
  },
  lastMeasurement: {
    fr: 'Dernier relevé',
    en: 'Last record',
    ja: '前回の測定日',
  },
  lineageEmptyGraph: {
    fr: 'Le graphique de parenté sera affiché ici.',
    en: 'The lineage graph will be shown here.',
    ja: 'ここに系譜グラフが表示されます。',
  },
  lineageLoading: {
    fr: 'Chargement de la parenté...',
    en: 'Loading lineage...',
    ja: '系譜を読み込み中…',
  },
  measurementCountsInvalid: {
    fr: 'Les comptages doivent être des nombres entiers (0 compris).',
    en: 'Counts must be whole numbers (0 included).',
    ja: '個数は0以上の整数で入力してください。',
  },
  measurementCountsRequired: {
    fr: 'Polypes et éphyrules sont obligatoires.',
    en: 'Polyps and ephyrae are required.',
    ja: 'ポリプ数とエフィラ数を入力してください。',
  },
  measurementDate: {
    fr: 'Date du relevé',
    en: 'Record date',
    ja: '測定日',
  },
  measurementDateBeforeCreationError: {
    fr: 'La date du relevé ne peut pas précéder la création de la boîte.',
    en: 'The record date cannot precede the box creation date.',
    ja: '測定記録の日付は容器の作成日より前にできません。',
  },
  measurementDateFutureError: {
    fr: 'La date du relevé ne peut pas être dans le futur.',
    en: 'The record date cannot be in the future.',
    ja: '測定記録に未来の日付は指定できません。',
  },
  measurementForbidden: {
    fr: 'Ce compte ne peut pas créer de relevé. Merci de contacter un administrateur.',
    en: 'This account cannot create records. Please contact your administrator.',
    ja: 'このアカウントでは測定記録を作成できません。管理者にお問い合わせください。',
  },
  measurementWeekChangeForbidden: {
    fr: 'Seul un administrateur peut déplacer un relevé vers une autre semaine. Merci de contacter un administrateur.',
    en: 'Only an administrator can move a record to another week. Please contact your administrator.',
    ja: '測定記録を別の週へ移動できるのは管理者のみです。管理者にお問い合わせください。',
  },
  measurementWeekConflict: {
    fr: 'Un relevé existe déjà pour cette boîte cette semaine. Les données affichées ont été actualisées.',
    en: 'A record already exists for this box this week. The displayed data has been refreshed.',
    ja: 'この容器の今週の測定記録はすでに存在します。表示データを更新しました。',
  },
  measurementWeekTooOldForbidden: {
    fr: 'Vous pouvez saisir un relevé uniquement pour la semaine en cours ou la semaine précédente. Merci de contacter un administrateur.',
    en: 'You can only add a record for the current week or the previous week. Please contact your administrator.',
    ja: '測定記録の追加は今週または先週分のみ可能です。管理者にお問い合わせください。',
  },
  missedEntryAdd: {
    fr: 'Ajouter un oubli',
    en: 'Add a missed entry',
    ja: '記録漏れを追加',
  },
  missedEntryLostAnswer: {
    fr: 'Pas de réponse du serveur. Rien n’a été enregistré : réessayez.',
    en: 'No answer from the server. Nothing was saved: try again.',
    ja: 'サーバーから応答がありません。保存されていないため、もう一度お試しください。',
  },
  missedEntryMove: {
    fr: 'Déplacement oublié',
    en: 'Missed movement',
    ja: '記録漏れの移動記録',
  },
  missedEntryReadFailed: {
    fr: 'Pas de réponse du serveur. Rechargez la fiche avant de réessayer.',
    en: 'No answer from the server. Reload the box before trying again.',
    ja: 'サーバーから応答がありません。再読み込みしてからもう一度お試しください。',
  },
  missedEntryRecord: {
    fr: 'Relevé oublié',
    en: 'Missed record',
    ja: '記録漏れの測定記録',
  },
  missedRecordSalinityInvalid: {
    fr: 'La salinité doit être un nombre positif ou nul.',
    en: 'Salinity must be zero or a positive number.',
    ja: '塩分は0以上の数値で入力してください。',
  },
  missedRecordSaved: {
    fr: 'Relevé ajouté.',
    en: 'Record added.',
    ja: '測定記録を追加しました。',
  },
  missedRecordTitle: {
    fr: 'Ajouter un relevé',
    en: 'Add a record',
    ja: '測定記録を追加',
  },
  missedRecordWeekUnavailable: {
    fr: 'Choisissez une semaine sans relevé parmi celles proposées.',
    en: 'Choose one of the weeks without a record.',
    ja: '測定記録のない週から選んでください。',
  },
  missedWeekAdd: {
    fr: 'Ajouter',
    en: 'Add',
    ja: '追加',
  },
  missedWeekAddLabel: {
    fr: 'Ajouter un relevé entre le {start} et le {end}',
    en: 'Add a record between {start} and {end}',
    ja: '{start}から{end}までの測定記録を追加',
  },
  missedWeekNone: {
    fr: 'Pas de relevé',
    en: 'No record',
    ja: '測定記録なし',
  },
  missedWeeksCount: {
    fr: '{count} semaines sans relevé',
    en: '{count} weeks without a record',
    ja: '測定記録のない週：{count}週',
  },
  missedWeeksRange: {
    fr: '{start} au {end}',
    en: '{start} to {end}',
    ja: '{start}から{end}まで',
  },
  modifyWeeklyMeasurement: {
    fr: 'Modifier le relevé',
    en: 'Edit record',
    ja: '測定記録を編集',
  },
  newMeasurement: {
    fr: 'Nouveau relevé',
    en: 'New record',
    ja: '新しい測定記録',
  },
  noDate: {
    fr: 'aucune date',
    en: 'no date',
    ja: '日付なし',
  },
  noMeasurementHistory: {
    fr: 'Aucun relevé pour cette boîte.',
    en: 'No record for this box.',
    ja: 'この容器の測定記録はありません。',
  },
  noPlannedWeekday: {
    fr: 'Aucun jour de relevé',
    en: 'No record day',
    ja: '記録日なし',
  },
  observationPlaceholder: {
    fr: 'Observation pour le laboratoire',
    en: 'Observation for the laboratory',
    ja: '飼育メモ',
  },
  plannedWeekdayForbidden: {
    fr: 'Ce compte ne peut pas modifier le jour de relevé. Merci de contacter un administrateur.',
    en: 'This account cannot change the record day. Please contact your administrator.',
    ja: 'このアカウントでは記録日を変更できません。管理者に連絡してください。',
  },
  plannedWeekdayLabel: {
    fr: 'Jour de relevé',
    en: 'Record day',
    ja: '記録日',
  },
  plannedWeekdaySaveError: {
    fr: 'Impossible d’enregistrer le jour de relevé.',
    en: 'Could not save the record day.',
    ja: '記録日を保存できませんでした。',
  },
  plannedWeekdayValueNone: {
    fr: 'aucun jour',
    en: 'no day',
    ja: '曜日なし',
  },
  saveMeasurement: {
    fr: 'Enregistrer le relevé',
    en: 'Save this record',
    ja: '測定記録を保存',
  },
  saveMeasurementEdit: {
    fr: 'Enregistrer les modifications',
    en: 'Save changes',
    ja: '変更を保存',
  },
};
