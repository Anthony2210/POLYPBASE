export const speciesCodes = {
  speciesCodeChangeAction: {
    fr: 'Changer le code',
    en: 'Change code',
    ja: 'コードを変更',
  },
  speciesCodeChangeApplyError: {
    fr: 'Le changement de code n’a pas pu être appliqué. Vérifiez l’aperçu puis réessayez.',
    en: 'The code change could not be applied. Review the preview and try again.',
    ja: '種コードの変更を適用できませんでした。プレビューを確認して再試行してください。',
  },
  speciesCodeChangeApplying: {
    fr: 'Application…',
    en: 'Applying…',
    ja: '適用中…',
  },
  speciesCodeChangeBlockedHeading: {
    fr: 'Changement bloqué ({current} → {proposed})',
    en: 'Change blocked ({current} → {proposed})',
    ja: '変更できません（{current} → {proposed}）',
  },
  speciesCodeChangeBlockedIntro: {
    fr: 'Impossible d’appliquer ce code pour les raisons suivantes :',
    en: 'This code cannot be applied for the following reasons:',
    ja: '次の理由により、このコードは適用できません：',
  },
  speciesCodeChangeBlockerAssignedMessage: {
    fr: 'Ce code est déjà attribué à {species} dans cette structure.',
    en: 'This code is already assigned to {species} in this institution.',
    ja: 'このコードは、この機関の{species}にすでに割り当てられています。',
  },
  speciesCodeChangeBlockerBoxBatchCollisionMessage: {
    fr: 'Plusieurs boîtes recevraient le même code : {codes}.',
    en: 'Multiple boxes would receive the same code: {codes}.',
    ja: '複数の容器に同じコードが割り当てられます：{codes}。',
  },
  speciesCodeChangeBlockerBoxCollisionMessage: {
    fr: 'Code de boîte déjà utilisé dans cette structure : {codes}.',
    en: 'Box code already used in this institution: {codes}.',
    ja: 'この容器コードはすでにこの機関で使用されています：{codes}。',
  },
  speciesCodeChangeBlockerBoxCollisionOutsideMessage: {
    fr: 'Code de boîte déjà utilisé dans une autre structure : {codes}.',
    en: 'Box code already used in another institution: {codes}.',
    ja: 'この容器コードはすでに他の機関で使用されています：{codes}。',
  },
  speciesCodeChangeBlockerBoxReservedMessage: {
    fr: 'Code de boîte déjà réservé dans l’historique : {codes}.',
    en: 'Box code already reserved in history: {codes}.',
    ja: 'この容器コードは履歴で予約済みです：{codes}。',
  },
  speciesCodeChangeBlockerBoxReservedOutsideMessage: {
    fr: 'Code de boîte réservé dans l’historique d’une autre structure : {codes}.',
    en: 'Box code reserved in another institution’s history: {codes}.',
    ja: 'この容器コードは他の機関の履歴で予約済みです：{codes}。',
  },
  speciesCodeChangeBlockerBoxStrainMismatchMessage: {
    fr: 'Le code de boîte ne correspond pas à sa souche : {codes}.',
    en: 'Box code does not match its strain: {codes}.',
    ja: '容器コードが系統コードと一致しません：{codes}。',
  },
  speciesCodeChangeBlockerCurrentUnusableMessage: {
    fr: 'Le code d’espèce actuel n’est pas un code valide à 3 lettres.',
    en: 'The current species code is not a valid 3-letter code.',
    ja: '現在の種コードは有効な3文字コードではありません。',
  },
  speciesCodeChangeBlockerHistoryUnresolvedMessage: {
    fr: 'Historique d’identifiant non résolu pour : {codes}.',
    en: 'Unresolved identifier history for: {codes}.',
    ja: '次の容器の識別子履歴が未解決です：{codes}。',
  },
  speciesCodeChangeBlockerIdentityGeneralMessage: {
    fr: 'Un lien d’identité de souche ne correspond pas à ce code d’espèce.',
    en: 'A strain identity record does not match this species code.',
    ja: '系統の識別情報とこの種コードが一致しません。',
  },
  speciesCodeChangeBlockerIdentityMismatchMessage: {
    fr: 'Lien de code d’espèce incohérent pour la souche : {codes}.',
    en: 'Inconsistent species code link for strain: {codes}.',
    ja: '系統の種コードの紐付けに不整合があります：{codes}。',
  },
  speciesCodeChangeBlockerMissingMessage: {
    fr: 'Cette espèce n’a pas encore de code d’espèce attribué.',
    en: 'This species does not have an assigned species code yet.',
    ja: 'この種にはまだ種コードが割り当てられていません。',
  },
  speciesCodeChangeBlockerNamespaceInUseMessage: {
    fr: 'La numérotation existe déjà pour : {codes}.',
    en: 'Numbering is already in use for: {codes}.',
    ja: '次の採番範囲はすでに使用されています：{codes}。',
  },
  speciesCodeChangeBlockerNamespaceInUseOutsideMessage: {
    fr: 'La numérotation est déjà utilisée dans une autre structure : {codes}.',
    en: 'Numbering is already used in another institution: {codes}.',
    ja: '次の採番範囲は他の機関で使用されています：{codes}。',
  },
  speciesCodeChangeBlockerNamespaceReservedMessage: {
    fr: 'La numérotation est déjà réservée pour : {codes}.',
    en: 'Numbering is already reserved for: {codes}.',
    ja: '次の採番範囲はすでに予約されています：{codes}。',
  },
  speciesCodeChangeBlockerNoncanonicalBoxMessage: {
    fr: 'Format de code ancien non pris en charge pour la boîte : {codes}.',
    en: 'Legacy code format not supported for box: {codes}.',
    ja: '旧形式の容器コードは自動変更できません：{codes}。',
  },
  speciesCodeChangeBlockerNoncanonicalStrainMessage: {
    fr: 'Format de code ancien non pris en charge pour la souche : {codes}.',
    en: 'Legacy code format not supported for strain: {codes}.',
    ja: '旧形式の系統コードは自動変更できません：{codes}。',
  },
  speciesCodeChangeBlockerOtherSpeciesMessage: {
    fr: 'Ce code est déjà utilisé par une autre espèce dans cette structure.',
    en: 'This code is already used by another species in this institution.',
    ja: 'このコードは、この機関の別の種ですでに使用されています。',
  },
  speciesCodeChangeBlockerReviewedIdentityMessage: {
    fr: 'Identifiant historique protégé : {codes}.',
    en: 'Protected historical identifier: {codes}.',
    ja: '保護された履歴識別子です：{codes}。',
  },
  speciesCodeChangeBlockerStrainBatchCollisionMessage: {
    fr: 'Plusieurs souches recevraient le même code : {codes}.',
    en: 'Multiple strains would receive the same code: {codes}.',
    ja: '複数の系統に同じコードが割り当てられます：{codes}。',
  },
  speciesCodeChangeBlockerStrainCollisionMessage: {
    fr: 'Code de souche déjà utilisé dans cette structure : {codes}.',
    en: 'Strain code already used in this institution: {codes}.',
    ja: 'この系統コードはすでにこの機関で使用されています：{codes}。',
  },
  speciesCodeChangeBlockerStrainCollisionOutsideMessage: {
    fr: 'Code de souche déjà utilisé dans une autre structure : {codes}.',
    en: 'Strain code already used in another institution: {codes}.',
    ja: 'この系統コードはすでに他の機関で使用されています：{codes}。',
  },
  speciesCodeChangeBlockerStrainForeignMessage: {
    fr: 'Souche appartenant à une autre structure : {codes}.',
    en: 'Strain owned by another institution: {codes}.',
    ja: '他の機関が所有する系統です：{codes}。',
  },
  speciesCodeChangeBlockerStrainNotExclusiveMessage: {
    fr: 'Souche non détenue exclusivement par cette structure : {codes}.',
    en: 'Strain not exclusively owned by this institution: {codes}.',
    ja: 'この機関が単独で所有していない系統です：{codes}。',
  },
  speciesCodeChangeBlockerStrainPrefixMessage: {
    fr: 'La souche ne commence pas par le code actuel : {codes}.',
    en: 'Strain does not start with the current code: {codes}.',
    ja: '系統コードが現在の種コードで始まっていません：{codes}。',
  },
  speciesCodeChangeBlockerStrainSharedMessage: {
    fr: 'Souche aussi utilisée par une autre structure : {codes}.',
    en: 'Strain also used by another institution: {codes}.',
    ja: '他の機関でも使用されている系統です：{codes}。',
  },
  speciesCodeChangeBlockerStrainUnownedMessage: {
    fr: 'Souche historique sans structure propriétaire : {codes}.',
    en: 'Legacy strain without an owning institution: {codes}.',
    ja: '所有機関が未設定の旧系統です：{codes}。',
  },
  speciesCodeChangeBlockerUnchangedMessage: {
    fr: 'Le nouveau code est identique au code actuel.',
    en: 'The new code is identical to the current code.',
    ja: '新しいコードが現在のコードと同じです。',
  },
  speciesCodeChangeBlockerUnknownCodesMessage: {
    fr: 'Une contrainte empêche ce changement pour : {codes}.',
    en: 'A constraint prevents this change for: {codes}.',
    ja: '制約により次を変更できません：{codes}。',
  },
  speciesCodeChangeBlockerUnknownMessage: {
    fr: 'Une contrainte empêche ce changement pour le moment.',
    en: 'A constraint prevents this change for now.',
    ja: '制約により、現在は変更できません。',
  },
  speciesCodeChangeBlockerUnplannedStrainsMessage: {
    fr: 'Ce code est lié à {count} autre(s) souche(s) hors de cette espèce.',
    en: 'This code is linked to {count} other strain(s) outside this species.',
    ja: 'このコードはこの種以外の{count}件の系統に紐付いています。',
  },
  speciesCodeChangeBoxExampleSummary: {
    fr: 'Exemple de boîte : {before} → {after}',
    en: 'Box example: {before} → {after}',
    ja: '容器の例：{before} → {after}',
  },
  speciesCodeChangeBoxListProposed: {
    fr: 'Nouveau code',
    en: 'New code',
    ja: '新しいコード',
  },
  speciesCodeChangeBusyError: {
    fr: 'Une autre opération est en cours sur ces codes. Réessayez dans un instant.',
    en: 'Another code operation is in progress. Try again in a moment.',
    ja: '別のコード処理が進行中です。少し待ってから再試行してください。',
  },
  speciesCodeChangeCodeFormatError: {
    fr: 'Le code doit contenir exactement 3 lettres de A à Z.',
    en: 'The code must be exactly 3 letters from A to Z.',
    ja: 'コードはA〜Zの3文字で入力してください。',
  },
  speciesCodeChangeCodeRequiredError: {
    fr: 'Saisissez un nouveau code à 3 lettres.',
    en: 'Enter a new 3-letter code.',
    ja: '新しい3文字のコードを入力してください。',
  },
  speciesCodeChangeConfirmAction: {
    fr: 'Appliquer le changement',
    en: 'Apply change',
    ja: '変更を適用',
  },
  speciesCodeChangeConsequenceLabelsText: {
    fr: 'Les étiquettes des boîtes renommées devront être réimprimées (aucune impression automatique).',
    en: 'Labels of renamed boxes must be reprinted (nothing prints automatically).',
    ja: 'コード変更後の容器ラベルは再印刷が必要です（自動印刷はされません）。',
  },
  speciesCodeChangeConsequenceNoLabelsText: {
    fr: 'Aucune étiquette n’a besoin d’être réimprimée.',
    en: 'No label needs to be reprinted.',
    ja: 'ラベルの再印刷は必要ありません。',
  },
  speciesCodeChangeConsequenceOldCodeText: {
    fr: 'Les anciens codes de boîte permettent toujours de retrouver la boîte.',
    en: 'Old box codes still find the box.',
    ja: '古い容器コードでも引き続き容器を検索できます。',
  },
  speciesCodeChangeConsequenceQrText: {
    fr: 'Les QR codes déjà imprimés continuent de fonctionner.',
    en: 'Existing QR codes keep working.',
    ja: '印刷済みのQRコードはそのまま使えます。',
  },
  speciesCodeChangeConsequenceRecordsText: {
    fr: 'Les relevés, emplacements, déplacements et historiques restent inchangés.',
    en: 'Records, locations, moves, and history stay unchanged.',
    ja: '測定記録・設置場所・移動・履歴は変更されません。',
  },
  speciesCodeChangeConsequencesHeading: {
    fr: 'Conséquences',
    en: 'Consequences',
    ja: '影響と注意点',
  },
  speciesCodeChangeCurrentLabel: {
    fr: 'Code actuel',
    en: 'Current code',
    ja: '現在のコード',
  },
  speciesCodeChangeDialogTitle: {
    fr: 'Changer le code d’espèce',
    en: 'Change species code',
    ja: '種コードを変更',
  },
  speciesCodeChangeEditInvalidatedHint: {
    fr: 'Saisissez un nouveau code puis lancez l’aperçu pour voir ce qui changera.',
    en: 'Enter a new code and run Preview to see what will change.',
    ja: '新しいコードを入力してプレビューを実行すると、変更内容を確認できます。',
  },
  speciesCodeChangeForbidden: {
    fr: 'Ce compte ne peut pas prévisualiser un changement de code espèce. Merci de contacter un administrateur.',
    en: 'This account cannot preview a species code change. Please contact your administrator.',
    ja: 'このアカウントでは種コードの変更をプレビューできません。管理者にお問い合わせください。',
  },
  speciesCodeChangeLostResponseMessage: {
    fr: 'Réponse non reçue pour {current} → {proposed}. Renvoyez la même demande pour vérifier ou terminer.',
    en: 'No response received for {current} → {proposed}. Resend the same request to finish or confirm.',
    ja: '{current} → {proposed}の応答を受信できませんでした。同じリクエストを再送信して確認してください。',
  },
  speciesCodeChangeNewLabel: {
    fr: 'Nouveau code (3 lettres)',
    en: 'New code (3 letters)',
    ja: '新しいコード（3文字）',
  },
  speciesCodeChangeNoItemsRenameSummary: {
    fr: 'Aucune souche ni boîte à renommer : seul le code d’espèce changera.',
    en: 'No strain or box to rename: only the species code will change.',
    ja: '変更対象の系統や容器はなく、種コードのみ変更されます。',
  },
  speciesCodeChangePermanentBoxesNotice: {
    fr: 'Ce changement est définitif : les boîtes ne pourront pas reprendre l’ancien code.',
    en: 'This change is permanent: boxes cannot revert to the old code.',
    ja: 'この変更は元に戻せません。容器を以前のコードに戻すことはできません。',
  },
  speciesCodeChangePermanentStrainsNotice: {
    fr: 'Ce changement est définitif : les souches ne pourront pas reprendre l’ancien code.',
    en: 'This change is permanent: strains cannot revert to the old code.',
    ja: 'この変更は元に戻せません。系統を以前のコードに戻すことはできません。',
  },
  speciesCodeChangePlanChangedError: {
    fr: 'Les données ont changé depuis l’aperçu. Vérifiez le nouvel aperçu avant de confirmer.',
    en: 'Data changed since the preview. Review the new preview before confirming.',
    ja: 'プレビュー後にデータが変更されました。確定する前に新しいプレビューを確認してください。',
  },
  speciesCodeChangePreviewAction: {
    fr: 'Prévisualiser',
    en: 'Preview',
    ja: 'プレビュー',
  },
  speciesCodeChangePreviewError: {
    fr: 'Impossible de charger l’aperçu du changement de code. Réessayez.',
    en: 'Could not load the code change preview. Try again.',
    ja: 'コード変更のプレビューを読み込めませんでした。再試行してください。',
  },
  speciesCodeChangePreviewLoadingText: {
    fr: 'Calcul de l’aperçu…',
    en: 'Calculating preview…',
    ja: 'プレビューを計算しています…',
  },
  speciesCodeChangeResendAction: {
    fr: 'Renvoyer la même demande',
    en: 'Resend same request',
    ja: '同じリクエストを再送信',
  },
  speciesCodeChangeResending: {
    fr: 'Vérification…',
    en: 'Checking…',
    ja: '確認中…',
  },
  speciesCodeChangeShowAllBoxes: {
    fr: 'Afficher les {count} boîtes',
    en: 'Show all {count} boxes',
    ja: '容器をすべて表示（{count}個）',
  },
  speciesCodeChangeStatusBlocked: {
    fr: 'Bloquée',
    en: 'Blocked',
    ja: 'ブロック',
  },
  speciesCodeChangeStatusRename: {
    fr: 'Renommée',
    en: 'Renamed',
    ja: '変更',
  },
  speciesCodeChangeStatusUnchanged: {
    fr: 'Inchangée',
    en: 'Unchanged',
    ja: '変更なし',
  },
  speciesCodeChangeStrainExampleSummary: {
    fr: 'Exemple de souche : {before} → {after}',
    en: 'Strain example: {before} → {after}',
    ja: '系統の例：{before} → {after}',
  },
  speciesCodeChangeSuccessMessage: {
    fr: 'Code d’espèce changé : {old} → {new}. Les étiquettes des boîtes renommées sont à réimprimer.',
    en: 'Species code changed: {old} → {new}. Labels of renamed boxes must be reprinted.',
    ja: '種コードを変更しました：{old} → {new}。コード変更後の容器ラベルは再印刷が必要です。',
  },
  speciesCodeChangeSuccessNoBoxesMessage: {
    fr: 'Code d’espèce changé : {old} → {new}.',
    en: 'Species code changed: {old} → {new}.',
    ja: '種コードを変更しました：{old} → {new}。',
  },
  speciesCodeChangeTransitionSummary: {
    fr: 'Changement prévu : {current} → {proposed}',
    en: 'Planned change: {current} → {proposed}',
    ja: '変更予定：{current} → {proposed}',
  },
  speciesCodeChangeUnchangedCountsSummary: {
    fr: 'Inchangés : {strains}, {boxes}.',
    en: 'Unchanged: {strains}, {boxes}.',
    ja: '変更なし：{strains}、{boxes}。',
  },
  speciesCodeChangeWarningBoxWithoutCodeWarning: {
    fr: 'Boîte sans le code actuel, conservée telle quelle : {codes}.',
    en: 'Box without the current code, kept as is: {codes}.',
    ja: '現在の種コードを持たない容器はそのまま維持されます：{codes}。',
  },
  speciesCodeChangeWarningMissingGlobalIdWarning: {
    fr: '{count} boîte(s) sans identifiant global continuent de fonctionner par code.',
    en: '{count} box(es) without a global identifier keep working by code.',
    ja: 'グローバル識別子のない{count}件の容器は引き続きコードで機能します。',
  },
  speciesCodeChangeWarningNoncanonicalStrainWarning: {
    fr: 'Souche au format ancien, conservée telle quelle : {codes}.',
    en: 'Strain with a legacy format, kept as is: {codes}.',
    ja: '旧形式の系統はそのまま維持されます：{codes}。',
  },
  speciesCodeChangeWarningOtherSpeciesBoxesWarning: {
    fr: '{count} boîte(s) d’une autre espèce portent le code actuel et restent inchangées.',
    en: '{count} box(es) of another species carry the current code and stay unchanged.',
    ja: '別の種の{count}件の容器が現在のコードを持っていますが変更されません。',
  },
  speciesCodeChangeWarningOutsideWarning: {
    fr: 'Ce code est déjà utilisé dans une autre structure.',
    en: 'This code is already used in another institution.',
    ja: 'このコードはすでに他の機関で使用されています。',
  },
  speciesCodeChangeWarningUnknownWarning: {
    fr: 'Point d’attention signalé pour ce changement.',
    en: 'Notice reported for this change.',
    ja: 'この変更に関する注意点があります。',
  },
  speciesCodeChangeWarningsHeading: {
    fr: 'Points d’attention',
    en: 'Notices',
    ja: '注意点',
  },
  speciesCodeChangeWillRenameSummary: {
    fr: '{strains} et {boxes} changeront de code.',
    en: '{strains} and {boxes} will change code.',
    ja: '{strains}と{boxes}のコードが変更されます。',
  },
  speciesCodeChangeWormsAction: {
    fr: 'Changer le code en {code}',
    en: 'Change code to {code}',
    ja: 'コードを{code}に変更',
  },
  speciesCodeDataIssue: {
    fr: 'Anomalie des données du code espèce. Une vérification est nécessaire.',
    en: 'Species code data inconsistency. A review is required.',
    ja: '種コードのデータに不整合があります。確認が必要です。',
  },
  speciesCodeExhausted: {
    fr: 'Tous les codes possibles pour ce nom sont déjà utilisés.',
    en: 'Every possible code for this name is already in use.',
    ja: 'この学名に割り当てられるコードはすべて使用されています。',
  },
  speciesCodeHistoricalConflict: {
    fr: 'Les souches existantes de cette espèce portent des codes incompatibles. Une vérification est nécessaire.',
    en: 'Existing strains of this species carry conflicting codes. A review is needed.',
    ja: 'この種の既存の系統に割り当てられた種コードが一致していません。確認が必要です。',
  },
  speciesCodeNameNotDerivable: {
    fr: 'Aucun code ne peut être déduit de ce nom scientifique.',
    en: 'No code can be derived from this scientific name.',
    ja: 'この学名から種コードを生成できません。',
  },
};
