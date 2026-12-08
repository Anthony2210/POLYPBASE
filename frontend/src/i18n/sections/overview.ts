export const overview = {
  overviewAnomalies: { fr: 'Anomalies', en: 'Anomalies', ja: '記録漏れ' },

  overviewBySpecies: { fr: 'Par espèce', en: 'By species', ja: '種別' },
  overviewByWeekday: {
    fr: 'Par jour prévu',
    en: 'By planned weekday',
    ja: '予定曜日別',
  },
  overviewByZone: {
    fr: 'Par emplacement',
    en: 'By location',
    ja: 'エリア別',
  },
  overviewChartTitle: {
    fr: 'Évolution des relevés',
    en: 'Record trend',
    ja: '測定記録の推移',
  },
  overviewDone: { fr: 'Fait', en: 'Done', ja: '記録済み' },
  overviewEmpty: {
    fr: 'Aucune boîte vivante à afficher.',
    en: 'No living box to display.',
    ja: '表示できる、生体が入った容器はありません。',
  },
  overviewFilterAllSpecies: {
    fr: 'Toutes les espèces',
    en: 'All species',
    ja: 'すべての種',
  },
  overviewFilters: { fr: 'Filtres', en: 'Filters', ja: 'フィルター' },
  overviewGroupBy: { fr: 'Regrouper', en: 'Group by', ja: 'グループ化' },
  overviewHistoryFailed: {
    fr: 'Impossible de charger cette période. Le graphique conserve la dernière période chargée.',
    en: 'Could not load this period. The graph keeps the last loaded period.',
    ja: 'この期間を読み込むことができませんでした。グラフには、最後に読み込んだ期間をそのまま表示します。',
  },
  overviewHistoryLoading: {
    fr: 'Chargement de l’historique demandé. La période précédente reste affichée.',
    en: 'Loading the requested history. The previous period remains displayed.',
    ja: '指定した履歴を読み込み中です。前の期間はそのまま表示します。',
  },
  overviewHistoryRetry: {
    fr: 'Réessayer le chargement',
    en: 'Retry loading',
    ja: '読み込みを再試行',
  },

  overviewNoDay: { fr: 'Sans jour', en: 'No day', ja: '曜日なし' },
  overviewNoGrouping: {
    fr: 'Aucun regroupement',
    en: 'No grouping',
    ja: 'グループ化なし',
  },
  overviewNoHistory: {
    fr: 'Aucun relevé sur cette période.',
    en: 'No reading in this period.',
    ja: 'この期間の測定記録はありません。',
  },
  overviewNoHistoryEver: {
    fr: 'Aucun historique de relevés.',
    en: 'No reading history yet.',
    ja: '測定記録の履歴はありません。',
  },
  overviewPlanningAddFilter: {
    fr: 'Ajouter un filtre',
    en: 'Add a filter',
    ja: 'フィルターを追加',
  },
  overviewPlanningApply: {
    fr: 'Appliquer',
    en: 'Apply',
    ja: '適用',
  },
  overviewPlanningBoxDay: {
    fr: 'Jour de relevé : {box}',
    en: 'Record day: {box}',
    ja: '記録日：{box}',
  },
  overviewPlanningChooseDay: {
    fr: 'Choisir un jour',
    en: 'Choose a day',
    ja: '曜日を選択',
  },
  overviewPlanningConfirmMany: {
    fr: 'Modifier le jour de relevé de {count} boîtes : {day} ?',
    en: 'Set the record day for {count} boxes to {day}?',
    ja: '{count}個の容器の記録日を「{day}」に変更しますか？',
  },
  overviewPlanningConfirmOne: {
    fr: 'Modifier le jour de relevé de {count} boîte : {day} ?',
    en: 'Set the record day for {count} box to {day}?',
    ja: '{count}個の容器の記録日を「{day}」に変更しますか？',
  },
  overviewPlanningConfirmTitle: {
    fr: 'Confirmer le jour de relevé',
    en: 'Confirm record day',
    ja: '記録日の変更を確認',
  },
  overviewPlanningEdit: {
    fr: 'Modifier le planning',
    en: 'Edit planning',
    ja: '記録予定を編集',
  },
  overviewPlanningLimitError: {
    fr: 'Sélectionnez au maximum {max} boîtes avant d’appliquer.',
    en: 'Select at most {max} boxes before applying.',
    ja: '適用するには、選択する容器を{max}個以下にしてください。',
  },
  overviewPlanningPrint: { fr: 'Imprimer', en: 'Print', ja: '印刷' },
  overviewPlanningPrintTitle: {
    fr: 'Planning des relevés',
    en: 'Weekly record schedule',
    ja: '週間記録予定',
  },
  overviewPlanningQuickSaved: {
    fr: 'Jour enregistré.',
    en: 'Day saved.',
    ja: '曜日を保存しました。',
  },
  overviewPlanningRemoveFilter: {
    fr: 'Retirer le filtre : {filter}',
    en: 'Remove filter: {filter}',
    ja: 'フィルターを削除：{filter}',
  },
  overviewPlanningSaveError: {
    fr: 'Impossible de confirmer la modification. Rechargez la page pour vérifier le planning avant de réessayer.',
    en: 'Could not confirm the change. Reload the page to check the schedule before trying again.',
    ja: '変更を確認できませんでした。再試行する前にページを再読み込みし、記録予定を確認してください。',
  },
  overviewPlanningSelectAll: {
    fr: 'Tout sélectionner',
    en: 'Select all',
    ja: 'すべて選択',
  },
  overviewPlanningSelectBox: {
    fr: 'Sélectionner {box}',
    en: 'Select {box}',
    ja: '{box}を選択',
  },
  overviewPlanningSelectGroup: {
    fr: 'Sélectionner le groupe : {group}',
    en: 'Select group: {group}',
    ja: 'グループを選択：{group}',
  },
  overviewPlanningSelected: {
    fr: '{count} boîtes sélectionnées',
    en: '{count} boxes selected',
    ja: '{count}個の容器を選択中',
  },
  overviewPlanningSelectedOne: {
    fr: '{count} boîte sélectionnée',
    en: '{count} box selected',
    ja: '{count}個の容器を選択中',
  },
  overviewRefineList: {
    fr: 'Rechercher et filtrer',
    en: 'Search and filter',
    ja: '検索と絞り込み',
  },
  overviewResetFilters: { fr: 'Réinitialiser', en: 'Reset', ja: 'リセット' },
  overviewSearchPlaceholder: {
    fr: 'Code, espèce ou emplacement',
    en: 'Code, species or location',
    ja: 'コード、種、または設置場所',
  },
  overviewShowMore: { fr: 'Afficher plus', en: 'Show more', ja: 'さらに表示' },
  overviewShowing: { fr: 'affichées', en: 'shown', ja: '表示中' },
  overviewSort: { fr: 'Tri', en: 'Sort', ja: '並べ替え' },
  overviewSortNewest: {
    fr: 'Plus récent relevé',
    en: 'Latest reading',
    ja: '最新の測定記録',
  },
  overviewSortOldest: {
    fr: 'Plus ancien relevé',
    en: 'Oldest reading',
    ja: '最も古い測定記録',
  },
  overviewToRecord: { fr: 'À relever', en: 'To record', ja: '未記録' },

  overviewZoneRemaining: {
    fr: 'reste à relever',
    en: 'left to record',
    ja: '記録待ち',
  },
  overviewZoneUpToDate: { fr: 'à jour', en: 'up to date', ja: '記録完了' },
};
