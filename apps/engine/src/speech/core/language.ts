// The language of a transcript from its words, for models that recognise the speech without naming its language
// (Parakeet). Function words are about a third of running speech in every language, so counting them settles a few
// sentences; a word shared by several languages ("de", "a") counts for each, divided by how many share it.

/** Per language Parakeet TDT 0.6B v3 knows (its model card), by ISO 639-1 code. */
const FUNCTION_WORDS: Record<string, string> = {
	bg: 'и на да се не за от че са по как това ще ли ми си но като аз той тя те ние беше има няма защото какво много още само може където когато съм',
	hr: 'i je u se na da su za od s sam ne što kao ali ili bi iz to koji koja koje nije smo već samo jer ako kako gdje sve još bio bila biti ovo može',
	cs: 'a je se v na že to s z do o jsem jsou ale jak pro jako by za byl bylo když nebo co tak už jen není kde proto jsme který která které být ještě může protože',
	da: 'og i at det er en til på som af for ikke med de den der jeg har et om var han hun vi du men så kan skal hvad nogle fra bliver havde også hvor når noget meget',
	nl: 'de het een en van ik is dat niet in te zijn op met voor er maar die ook aan als dan je we hij ze wat bij naar heeft hebben wordt deze dit nog kan geen waar omdat',
	en: 'the and of to a in is that it you was for on are with as be this have or not they we he she but what there can which do at from an if so will just about when how',
	et: 'ja on ei et see kui ka ta ma oli mis aga siis nii seda oma või me ning olen kes veel nagu sest kuidas väga ole olid saab need selle kus juba ainult',
	fi: 'ja on ei että se hän oli kun niin mutta minä mitä jos ovat tämä kuin nyt me olen sen myös vain sitten tai joka mikä miten olla voi ole koska missä paljon vielä kanssa',
	fr: 'le la les de des et est un une que qui dans pour pas ne sur il elle je nous vous avec ce cette sont mais ou plus par au aux du on été être fait comme tout très où parce',
	de: 'der die das und ist nicht ich ein eine zu den mit sich auf für von dem es wir sie er auch so dass wie aber sind war noch nur bei nach werden wenn oder kann haben hat weil',
	el: 'και το να του η της με που την από για είναι στο δεν τα ο θα οι στην τον αυτό μου σε ότι μας ένα αλλά πως τι αν ήταν έχει γιατί πολύ όταν',
	hu: 'a az és hogy nem is egy ez meg de van volt csak ha már mint még azt ki el mert vagy nagyon lesz ezt itt ott kell én ő mi minden lehet amikor hogyan',
	it: 'il la di che e è un una per non con sono mi si ho lo ma le ha i del della al alla nel gli questo questa come da più anche cosa quando molto perché dove abbiamo essere',
	lv: 'un ir ka es to nav par ar no bet kas tas uz kā vai tā lai viņš viņa mēs jau tikai arī vēl bija būs ļoti kad ja šis kur man tad jo',
	lt: 'ir yra kad ne tai aš į su iš bet kaip jis ji ar mes už tik dar jau buvo nuo po čia labai bus kai jei šis kur man kas būti nėra nes',
	mt: 'il li ta u ma dan din hija huwa biex jew minn għal fuq kien kienet fil tal lil aktar meta kif imma jien aħna hemm mhux dak dik ukoll għax kull',
	pl: 'i w nie na się że jest z to do jak co a o ale tak za od po są był była tylko być czy dla już ja mnie jego jej ten ta kiedy gdzie bardzo może przez który ponieważ',
	pt: 'o a de que e do da em um uma para com não os as no na por mais mas foi ao ele ela se eu você isso muito já também são está quando como tem ser onde porque nós então',
	ro: 'și de la că în nu un o cu pe este să mai din ce am care se ca a fost sunt pentru dar au fi asta el ea noi sau când unde foarte după această acest doar trebuie',
	sk: 'a je sa v na že to s z do o som sú ale ako pre by za bol bolo keď alebo čo tak už len nie kde preto sme ktorý ktorá ktoré byť ešte môže pretože veľmi',
	sl: 'in je se v na da so za ne to sem pa tudi z ali kot bi iz po ki kaj samo ko če še bil bila smo ni kako kje vse lahko zelo ker biti',
	es: 'el la de que y en un una los las es no se por con para lo del al como más pero su me ya todo esta este está si sí yo muy cuando qué tengo tiene hay donde porque también ser hacer',
	sv: 'och i att det är en som på för av med den inte har jag de ett var om han hon vi du men så kan ska från när också där vad mycket bara blir hade någon eller varför',
	ru: 'и в не на я что он с как это а по но мы ты она они к у из за же бы так от было был вот только когда уже для если есть или мне его очень где потому',
	uk: 'і в не на я що він з як це а по але ми ти вона вони до у із за ж би так від було був ось тільки коли вже для якщо є або мені його дуже де тому та',
};

/** Least share of the words that are function words of the language found. */
const MIN_SHARE = 0.08;

const LANGUAGES_OF = new Map<string, string[]>();
for (const [code, list] of Object.entries(FUNCTION_WORDS))
	for (const w of new Set(list.split(' '))) LANGUAGES_OF.set(w, [...(LANGUAGES_OF.get(w) ?? []), code]);

/**
 * The language most of `words` are written in and how clearly it beats the next one (0.5 = a tie, 1 = no other
 * language has evidence), or null when too few are function words of any.
 */
export function identifyLanguage(words: Iterable<string>): { language: string; probability: number } | null {
	const score = new Map<string, number>();
	const hits = new Map<string, number>();
	let total = 0;
	for (const raw of words) {
		const w = raw
			.normalize('NFC')
			.toLowerCase()
			.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
		if (!w) continue;
		total++;
		const langs = LANGUAGES_OF.get(w) ?? [];
		for (const l of langs) {
			score.set(l, (score.get(l) ?? 0) + 1 / langs.length);
			hits.set(l, (hits.get(l) ?? 0) + 1);
		}
	}
	const [best, next] = [...score].sort((a, b) => b[1] - a[1]);
	if (!best || (hits.get(best[0]) ?? 0) < MIN_SHARE * total) return null;
	return {
		language: best[0],
		probability: Math.round((best[1] / (best[1] + (next?.[1] ?? 0))) * 1000) / 1000,
	};
}
