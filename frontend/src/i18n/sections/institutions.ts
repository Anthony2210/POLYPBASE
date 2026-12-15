export const institutions = {
  adminOrganizations: {
    fr: 'Structures partenaires',
    en: 'Partner institutions',
    ja: '提携機関',
  },
  adminTabInstitutionSettings: {
    fr: 'Paramètres de la structure',
    en: 'Institution settings',
    ja: '機関の設定',
  },
  institutionSettingsDeviationUpTo: {
    fr: 'Écart jusqu’à',
    en: 'Deviation up to',
    ja: '差の上限',
  },
  institutionSettingsErrorInvalid: {
    fr: 'Saisir un nombre.',
    en: 'Enter a number.',
    ja: '数値を入力してください。',
  },
  institutionSettingsErrorNotAboveWatch: {
    fr: 'Saisir une valeur supérieure à celle du niveau Normal.',
    en: 'Enter a value above the Normal limit.',
    ja: '正常の上限より大きい値を入力してください。',
  },
  institutionSettingsErrorNotPositive: {
    fr: 'Saisir une valeur supérieure à 0.',
    en: 'Enter a value greater than 0.',
    ja: '0より大きい値を入力してください。',
  },
  institutionSettingsErrorRequired: {
    fr: 'Saisir une valeur.',
    en: 'Enter a value.',
    ja: '値を入力してください。',
  },
  institutionSettingsErrorTooLarge: {
    fr: 'Saisir une valeur jusqu’à {max}.',
    en: 'Enter a value up to {max}.',
    ja: '{max}以下の値を入力してください。',
  },
  institutionSettingsErrorTooPrecise: {
    fr: 'Saisir au plus une décimale.',
    en: 'Use at most one decimal place.',
    ja: '小数点以下は1桁までにしてください。',
  },
  institutionSettingsForbidden: {
    fr: 'Seul un administrateur de la structure peut modifier ces seuils. Merci de contacter un administrateur.',
    en: 'Only an institution administrator can change these thresholds. Please contact your administrator.',
    ja: 'これらのしきい値を変更できるのは機関の管理者のみです。管理者にお問い合わせください。',
  },
  institutionSettingsLoadErrorText: {
    fr: 'Les seuils n’ont pas pu être chargés.',
    en: 'The thresholds could not be loaded.',
    ja: 'しきい値を読み込めませんでした。',
  },
  institutionSettingsLoadErrorTitle: {
    fr: 'Seuils indisponibles',
    en: 'Thresholds unavailable',
    ja: 'しきい値を表示できません',
  },
  institutionSettingsNote: {
    fr: 'Par défaut : {watch} °C et {out} °C. Le second seuil doit être plus grand que le premier. Le nom du niveau est toujours écrit à côté de l’écart. Chaque modification est inscrite dans l’Historique.',
    en: 'Defaults: {watch} °C and {out} °C. The second threshold must be greater than the first. The level name is always written next to the deviation. Every change is recorded in History.',
    ja: '初期値は{watch} °Cと{out} °Cです。2つ目のしきい値は1つ目より大きくしてください。差の横には常にレベル名が表示されます。変更はすべて履歴に記録されます。',
  },
  institutionSettingsOutBeyond: {
    fr: 'Au-delà de {value} °C',
    en: 'Above {value} °C',
    ja: '{value} °Cを超える',
  },
  institutionSettingsOutBeyondUnset: {
    fr: 'Au-delà du second seuil',
    en: 'Above the second threshold',
    ja: '2つ目のしきい値を超える',
  },
  institutionSettingsOutThresholdLabel: {
    fr: 'À surveiller jusqu’à (°C)',
    en: 'Watch up to (°C)',
    ja: '要注意の上限（°C）',
  },
  institutionSettingsSaveErrorText: {
    fr: 'L’enregistrement a échoué. Vos valeurs sont conservées, vous pouvez réessayer.',
    en: 'Saving failed. Your values are kept, and you can try again.',
    ja: '保存に失敗しました。入力した値は残っているので、もう一度お試しください。',
  },
  institutionSettingsSaveErrorTitle: {
    fr: 'Seuils non enregistrés',
    en: 'Thresholds not saved',
    ja: 'しきい値を保存できませんでした',
  },
  institutionSettingsSaved: {
    fr: 'Seuils enregistrés.',
    en: 'Thresholds saved.',
    ja: 'しきい値を保存しました。',
  },
  institutionSettingsThresholdsHelp: {
    fr: 'Comparé à la moyenne des 4 dernières heures de chaque emplacement. Ces seuils colorent la courbe et l’écart sur l’accueil, pour toute la structure. Les couleurs sont fixes.',
    en: 'Compared with the mean over the last 4 hours of each location. These thresholds color the curve and the deviation on the home screen, for the whole institution. The colors are fixed.',
    ja: '各設置場所の直近4時間の平均水温と比較します。これらのしきい値は、機関全体でホーム画面の曲線と差の色分けに使われます。色は固定です。',
  },
  institutionSettingsThresholdsTitle: {
    fr: 'Écart à la consigne',
    en: 'Deviation from target',
    ja: '設定値との差',
  },
  institutionSettingsWatchThresholdLabel: {
    fr: 'Normal jusqu’à (°C)',
    en: 'Normal up to (°C)',
    ja: '正常の上限（°C）',
  },
};
