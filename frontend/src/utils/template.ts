export function fillTemplate(
  template: string,
  params: Record<string, string>,
): string {
  return Object.entries(params).reduce(
    (result, [name, value]) => result.replace(`{${name}}`, value),
    template,
  );
}
