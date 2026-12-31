export type Language = "zh" | "en";

let language: Language = "zh";

export function setLanguage(next: Language): void {
	language = next;
}

export function currentLanguage(): Language {
	return language;
}

export function t(zh: string, en: string): string {
	return language === "zh" ? zh : en;
}

export function plural(count: number, singular: string, pluralForm: string): string {
	return count === 1 ? singular : pluralForm;
}
