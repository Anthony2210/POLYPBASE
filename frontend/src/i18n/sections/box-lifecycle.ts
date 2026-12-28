export const boxLifecycle = {
  boxActivateAction: {
    fr: 'Réactiver le suivi',
    en: 'Enable tracking',
    ja: '管理を再有効化',
  },
  boxActivateForbidden: {
    fr: 'Seul un administrateur peut réactiver le suivi de cette boîte. Merci de contacter un administrateur.',
    en: 'Only an administrator can enable tracking for this box. Please contact your administrator.',
    ja: 'この容器の管理を再有効化できるのは管理者のみです。管理者にお問い合わせください。',
  },
  boxArchiveAction: {
    fr: 'Désactiver le suivi',
    en: 'Deactivate tracking',
    ja: '管理を無効化',
  },
  boxArchiveForbidden: {
    fr: 'Seul un administrateur peut désactiver le suivi de cette boîte. Merci de contacter un administrateur.',
    en: 'Only an administrator can deactivate tracking for this box. Please contact your administrator.',
    ja: 'この容器の管理を無効化できるのは管理者のみです。管理者にお問い合わせください。',
  },
  boxLifecycleActiveWithoutLocationWarning: {
    fr: 'La boîte deviendra active sans emplacement et restera signalée dans les anomalies à corriger.',
    en: 'The box will become active without a location and remain flagged as an anomaly to correct.',
    ja: '設置場所を決めずにこの容器を有効化します。場所が未設定のため、引き続き確認対象として表示されます。',
  },
  boxLifecycleAssignSubmit: {
    fr: 'Attribuer l’emplacement',
    en: 'Assign location',
    ja: '設置場所を割り当て',
  },
  boxLifecycleDeactivateSubmit: {
    fr: 'Confirmer la désactivation',
    en: 'Confirm deactivation',
    ja: '無効化を確定',
  },
  boxLifecycleDeactivateTitle: {
    fr: 'Désactiver la boîte',
    en: 'Deactivate box',
    ja: '容器を無効化',
  },
  boxLifecycleHistoricalReasonMissing: {
    fr: 'Motif absent des données historiques',
    en: 'Reason missing from historical data',
    ja: '過去のデータに理由の記録がありません',
  },
  boxLifecycleHistoricalReasonMissingHelp: {
    fr: 'Utilisez cette option uniquement lorsque le motif n’a jamais été conservé dans la source historique.',
    en: 'Use this only when the reason was never retained in the historical source.',
    ja: '過去の元データに理由が一度も記録されていなかった場合にのみ、この項目を選択してください。',
  },
  boxLifecycleKeepWithoutLocation: {
    fr: 'Conserver sans emplacement',
    en: 'Keep without a location',
    ja: '設置場所を設定せずに続行',
  },

  boxLifecycleLastLocationUnavailable: {
    fr: 'Cet ancien emplacement n’est plus disponible.',
    en: 'This previous location is no longer available.',
    ja: '以前の設置場所は現在利用できません。',
  },
  boxLifecycleLocationOptional: {
    fr: 'Emplacement pour l’activation (facultatif)',
    en: 'Location for activation (optional)',
    ja: '有効化時の設置場所（任意）',
  },
  boxLifecycleNewLocationRequired: {
    fr: 'Nouvel emplacement obligatoire',
    en: 'New location required',
    ja: '新しい設置場所が必要です',
  },
  boxLifecycleNotes: {
    fr: 'Note d’affectation',
    en: 'Location note',
    ja: '設置場所に関するメモ',
  },
  boxLifecycleNotesPlaceholder: {
    fr: 'Information utile sur ce nouvel emplacement',
    en: 'Useful information about this new location',
    ja: '新しい設置場所に関する補足情報',
  },
  boxLifecycleQualifyTitle: {
    fr: 'Qualifier la boîte',
    en: 'Qualify box',
    ja: '容器の状態を設定',
  },
  boxLifecycleReactivateSubmit: {
    fr: 'Confirmer la réactivation',
    en: 'Confirm reactivation',
    ja: '再有効化を確定',
  },
  boxLifecycleReactivateTitle: {
    fr: 'Réactiver la boîte',
    en: 'Reactivate box',
    ja: '容器を再有効化',
  },
  boxLifecycleReason: { fr: 'Justification', en: 'Reason', ja: '理由' },
  boxLifecycleReasonPlaceholder: {
    fr: 'Décrivez pourquoi cette boîte est désactivée',
    en: 'Describe why this box is being deactivated',
    ja: 'この容器を無効化する理由を入力してください',
  },
  boxLifecycleRepairAction: {
    fr: 'Corriger cette désactivation',
    en: 'Correct this deactivation',
    ja: 'この無効化を修正',
  },
  boxLifecycleRepairActivateSubmit: {
    fr: 'Rendre active',
    en: 'Make active',
    ja: '有効にする',
  },
  boxLifecycleRepairAfter: {
    fr: 'Après la correction',
    en: 'After the correction',
    ja: '修正後',
  },
  boxLifecycleRepairChangeOn: {
    fr: 'Changement le {date}',
    en: 'Change on {date}',
    ja: '{date}に変更',
  },
  boxLifecycleRepairClassifiedEvent: {
    fr: 'Classée inactive',
    en: 'Classified as inactive',
    ja: '無効に状態設定',
  },
  boxLifecycleRepairClassifiedTitle: {
    fr: 'Cette boîte était active ?',
    en: 'Was this box active?',
    ja: 'この容器は有効でしたか？',
  },
  boxLifecycleRepairDateSubmit: {
    fr: 'Changer la date',
    en: 'Change the date',
    ja: '日付を変更',
  },
  boxLifecycleRepairDateToChoose: {
    fr: 'Date à choisir',
    en: 'Date to choose',
    ja: '日付を選択',
  },
  boxLifecycleRepairEndInvalidError: {
    fr: 'Choisissez un dernier jour suivi après le {stoppedOn}, au plus tard le {latestOn}.',
    en: 'Choose a last tracked day after {stoppedOn} and no later than {latestOn}.',
    ja: '最終管理日は{stoppedOn}より後、{latestOn}以前の日付を選択してください。',
  },
  boxLifecycleRepairForbidden: {
    fr: 'Seul un administrateur peut corriger cette désactivation. Merci de contacter un administrateur.',
    en: 'Only an administrator can correct this deactivation. Please contact your administrator.',
    ja: 'この無効化を修正できるのは管理者のみです。管理者にお問い合わせください。',
  },
  boxLifecycleRepairHistoricalMovementError: {
    fr: 'Un déplacement reconstitué de la semaine du {date} empêche cette correction.',
    en: 'A reconstructed move in the week of {date} prevents this correction.',
    ja: '{date}の週に再構成された移動があるため、この修正はできません。',
  },
  boxLifecycleRepairInactiveTitle: {
    fr: 'Que s’est-il vraiment passé ?',
    en: 'What really happened?',
    ja: '実際には何がありましたか？',
  },
  boxLifecycleRepairInvalidError: {
    fr: 'La correction demandée est incomplète. Fermez la fenêtre et recommencez.',
    en: 'The requested correction is incomplete. Close this window and start again.',
    ja: '修正内容が不完全です。画面を閉じてやり直してください。',
  },
  boxLifecycleRepairKeptNote: {
    fr: 'Vos relevés et déplacements sont conservés.',
    en: 'Your records and moves are kept.',
    ja: '測定記録と移動はそのまま残ります。',
  },
  boxLifecycleRepairLastTrackedDay: {
    fr: 'Dernier jour suivi',
    en: 'Last tracked day',
    ja: '最終管理日',
  },
  boxLifecycleRepairLaterStopChoice: {
    fr: 'Elle a été arrêtée plus tard',
    en: 'It was stopped later',
    ja: 'もっと後に停止しました',
  },
  boxLifecycleRepairMergedError: {
    fr: 'Cette boîte contient l’historique d’une boîte fusionnée : cette correction n’est pas possible.',
    en: 'This box holds the history of a merged box, so this correction is not possible.',
    ja: 'この容器には統合された容器の履歴が含まれるため、この修正はできません。',
  },
  boxLifecycleRepairMistakeChoice: {
    fr: 'C’était une erreur, elle est vivante',
    en: 'It was a mistake, it is alive',
    ja: '誤りでした。生存しています',
  },
  boxLifecycleRepairMoveKeptNote: {
    fr: 'Un déplacement reste enregistré le {date} : {from} → {to}.',
    en: 'A move stays recorded on {date}: {from} → {to}.',
    ja: '{date}の移動（{from} → {to}）は記録に残ります。',
  },
  boxLifecycleRepairMovementConflictError: {
    fr: 'Un déplacement du {date} empêche cette correction.',
    en: 'A move on {date} prevents this correction.',
    ja: '{date}の移動があるため、この修正はできません。',
  },
  boxLifecycleRepairNotFoundError: {
    fr: 'Cette boîte n’est plus disponible dans cette structure.',
    en: 'This box is no longer available in this institution.',
    ja: 'この容器はこの機関では利用できなくなりました。',
  },
  boxLifecycleRepairPairRequiredError: {
    fr: 'La boîte a été réactivée le {date} : corrigez l’interruption entière.',
    en: 'The box was reactivated on {date}: correct the whole interruption.',
    ja: 'この容器は{date}に再有効化されています。中断全体を修正してください。',
  },
  boxLifecycleRepairPairTitle: {
    fr: 'Enlever cette interruption ?',
    en: 'Remove this interruption?',
    ja: 'この中断を取り消しますか？',
  },
  boxLifecycleRepairRecordConflictError: {
    fr: 'Un relevé du {date} empêche cette correction.',
    en: 'A record on {date} prevents this correction.',
    ja: '{date}の測定記録があるため、この修正はできません。',
  },
  boxLifecycleRepairRecordsKeptNote: {
    fr: 'Vos relevés sont conservés.',
    en: 'Your records are kept.',
    ja: '測定記録はそのまま残ります。',
  },
  boxLifecycleRepairRemoveSubmit: {
    fr: 'Enlever l’interruption',
    en: 'Remove the interruption',
    ja: '中断を取り消す',
  },
  boxLifecycleRepairStaleError: {
    fr: 'L’historique de cette boîte a changé. L’aperçu a été rechargé : vérifiez-le avant de corriger.',
    en: 'This box’s history changed. The preview was reloaded: check it before correcting.',
    ja: 'この容器の履歴が変更されました。プレビューを再読み込みしました。修正する前に確認してください。',
  },
  boxLifecycleRepairStopped: {
    fr: 'Arrêtée',
    en: 'Stopped',
    ja: '停止',
  },
  boxLifecycleRepairToday: {
    fr: 'Aujourd’hui',
    en: 'Today',
    ja: '現在',
  },
  boxLifecycleRepairTransplantConflictError: {
    fr: 'Un repiquage du {date} empêche cette correction.',
    en: 'A transplant on {date} prevents this correction.',
    ja: '{date}の移植があるため、この修正はできません。',
  },
  boxLifecycleRepairUnavailableError: {
    fr: 'L’historique de cette boîte a changé : cette correction n’est plus possible.',
    en: 'This box’s history changed, so this correction is no longer possible.',
    ja: 'この容器の履歴が変更されたため、この修正はできなくなりました。',
  },
  boxLifecycleRepairUnprovenError: {
    fr: 'L’historique ne permet pas de vérifier cette correction : elle n’est pas possible.',
    en: 'The history cannot confirm this correction, so it is not possible.',
    ja: '履歴からこの修正を確認できないため、修正できません。',
  },
  boxLifecycleRepairWeekConflictError: {
    fr: 'La semaine du {date} contient déjà un déplacement : cette correction n’est pas possible.',
    en: 'The week of {date} already has a move, so this correction is not possible.',
    ja: '{date}の週にはすでに移動があるため、この修正はできません。',
  },
  boxLifecycleRepairZoneInvalidError: {
    fr: 'Choisissez un emplacement actif de cette structure.',
    en: 'Choose an active location in this institution.',
    ja: 'この機関の有効な設置場所を選択してください。',
  },
  boxLifecycleReuseLocationAction: {
    fr: 'Réutiliser',
    en: 'Reuse',
    ja: '再利用',
  },
  boxLifecycleReuseLastLocation: {
    fr: 'Réutiliser cet emplacement',
    en: 'Reuse this location',
    ja: 'この設置場所を再利用',
  },
  boxLifecycleStatusActive: { fr: 'Active', en: 'Active', ja: '有効' },
  boxLifecycleStatusInactive: { fr: 'Inactive', en: 'Inactive', ja: '無効' },
  boxLifecycleTargetStatus: {
    fr: 'Statut à appliquer',
    en: 'Status to apply',
    ja: '設定するステータス',
  },
};
