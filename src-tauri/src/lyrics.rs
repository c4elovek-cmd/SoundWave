//! Поиск текста песни и таймингов для караоке.
//!
//! Логика повторяет Electron-версию один в один: те же варианты названия,
//! та же оценка совпадений, тот же запасной источник LRCLIB.
//! Genius отдаёт текст без таймингов, LRCLIB — текст с таймингами.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::soundcloud::BROWSER_UA;

const GENIUS_ORIGIN: &str = "https://genius.com";
const GENIUS_TIMEOUT: Duration = Duration::from_secs(12);
const GENIUS_CACHE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// Промах кэшируем короче: правила поиска меняются, и устаревшее «не
/// найдено» не должно держаться столько же, сколько найденный текст.
const MISS_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
const GENIUS_CACHE_LIMIT: usize = 200;

const LRCLIB_API: &str = "https://lrclib.net/api/search";
const LRCLIB_API_BASE: &str = "https://lrclib.net/api";
const LRCLIB_UA: &str = "SoundWave/0.1 (https://github.com/c4elovek-cmd/SoundWave)";
const LRCLIB_TIMEOUT: Duration = Duration::from_secs(10);
const KARALYR_API: &str = "https://karalyr.com/api/get";
const KARALYR_TIMEOUT: Duration = Duration::from_secs(10);
const LRCLIB_CACHE_LIMIT: usize = 200;

/// Бюджет поиска караоке — по образцу NeDotify (`LyricsLookup.BUDGET`):
/// вся цепочка запросов обязана уложиться в 8 секунд и `SYNCED_REQUEST_CAP`
/// сетевых запросов, чтобы панель не висела в «загрузке».
const SYNCED_BUDGET: Duration = Duration::from_secs(8);
const SYNCED_REQUEST_CAP: usize = 51;

/// TTL кэша таймингов — как `_ttl` в NeDotify: найденные тайминги (в том
/// числе слово-тайминговые) живут 30 дней, «не найдено» — сутки, чтобы
/// будущие пополнения источников сами становились видны.
const SYNC_CACHE_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const SYNC_MISS_TTL: Duration = Duration::from_secs(24 * 60 * 60);

/// Unison — открытый API слово-тайминговых текстов (TTML/LRC).
const UNISON_API: &str = "https://unison.boidu.dev/lyrics";
const UNISON_TIMEOUT: Duration = Duration::from_secs(6);
/// Минимальная числовая уверенность Unison при поиске без video id.
const UNISON_MIN_CONFIDENCE: f64 = 0.8;


/// Признаки перевода на Genius: такие результаты не берём, если артист другой.
const GENIUS_TRANSLATION_MARKERS: [&str; 6] = [
    "translation",
    "translations",
    "romanization",
    "romanizations",
    "перевод",
    "транскрипция",
];

/// Текст песни без таймингов.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PlainLyrics {
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lyrics: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Откуда взят текст: genius или lrclib.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Трек — версия с изменённым темпом (speed up, slowed и т. п.).
    ///
    /// Тайминги оригинала не подходят: строки караоке разъезжаются со
    /// звуком. Флаг говорит интерфейсу не включать караоке.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tempo_modified: Option<bool>,
}

/// Текст с таймингами строк (LRC).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncedLyrics {
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synced_lyrics: Option<String>,
    /// Караоке с точными слово-таймингами (TTML/QRC/YRC/RichSync),
    /// нормализованное в единый JSON `{syncType, lines}` — по образцу NeDotify.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub word_synced_lyrics: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Откуда взяты тайминги: lrclib, karalyr, lrcmux, unison, betterlyrics.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

type Cache = Mutex<HashMap<String, (Value, Instant)>>;

static PLAIN_CACHE: Lazy<Cache> = Lazy::new(|| Mutex::new(HashMap::new()));
static SYNC_CACHE: Lazy<Cache> = Lazy::new(|| Mutex::new(HashMap::new()));

/// Сбросить кэши текстов и таймингов: следующий запрос пойдёт в сеть.
///
/// Нужно кнопке «Попробовать снова»: иначе поиск вернёт то же запомненное
/// «не найдено», и повтор ничего не изменит.
pub fn clear_caches() {
    if let Ok(mut cache) = PLAIN_CACHE.lock() {
        cache.clear();
    }
    if let Ok(mut cache) = SYNC_CACHE.lock() {
        cache.clear();
    }
    // Повтор нажал человек: если источник отдыхал после 429, пауза могла быть
    // длинной (до часа), и поиск молча шёл только по запасному LRCLIB.
    // Явный повтор должен снова попробовать все источники.
    if let Ok(mut cooldown) = REQUEST_COOLDOWN.lock() {
        cooldown.clear();
    }
}

static HTTP: Lazy<reqwest::Client> = Lazy::new(|| {
    crate::net::builder()
        .user_agent(BROWSER_UA)
        .timeout(GENIUS_TIMEOUT)
        .build()
        .expect("не удалось собрать HTTP-клиент")
});

/// Паузы по источникам после ответа 429: имя источника → момент, до которого
/// его не трогаем.
static REQUEST_COOLDOWN: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Резервный загрузчик страниц Genius через встроенный WebView2.
pub type GeniusPageFallback = Box<
    dyn Fn(String, String) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Option<PlainLyrics>> + Send>,
        >
        + Send
        + Sync,
>;

/// Сколько секунд источник просит не трогать после ответа 429.
///
/// LRCLIB и Genius под нагрузкой отвечают «слишком много запросов», и без
/// паузы следующий поиск текста тратит запросы впустую снова и снова.
/// `Retry-After` бывает и числом секунд, и датой (RFC 7231) — понимаем оба.
fn retry_after_seconds(headers: &reqwest::header::HeaderMap) -> u64 {
    let Some(value) = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
    else {
        return 60;
    };
    let value = value.trim();

    if let Ok(seconds) = value.parse::<u64>() {
        return seconds.clamp(1, 3600);
    }

    // Дата вычитается из системного времени: лишняя зависимость ради
    // разбора одного заголовка не нужна.
    if let Some(target) = parse_http_date(value) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        return target.saturating_sub(now).clamp(1, 3600);
    }

    60
}

/// Дата HTTP в секундах эпохи: `Sun, 06 Nov 1994 08:49:37 GMT` и два
/// устаревших варианта из RFC 7231.
fn parse_http_date(value: &str) -> Option<u64> {
    // Дата HTTP в секундах эпохи: `Sun, 06 Nov 1994 08:49:37 GMT`, а также
    // устаревшие `Sunday, 06-Nov-94 08:49:37 GMT` и `Sun Nov  6 08:49:37 1994`.
    let date = match value.split_once(", ") {
        Some((_, rest)) => rest.to_string(),
        None => value.trim().to_string(),
    };
    let date = date.replace('-', " ");
    let parts: Vec<&str> = date.split_whitespace().collect();

    // Отсекаем форму asctime, где месяц стоит первым — она практически не
    // встречается, и тратить на неё код незачем.
    if parts.len() < 5 {
        return None;
    }

    let day: i64 = parts[0].parse().ok()?;
    let month = month_number(parts[1])?;
    let year: i64 = if parts[2].len() == 2 {
        1900 + parts[2].parse::<i64>().ok()?
    } else {
        parts[2].parse().ok()?
    };
    let time: Vec<i64> = parts[3]
        .split(':')
        .map(|p| p.parse::<i64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if time.len() != 3 {
        return None;
    }

    // Дни от эпохи по алгоритму, обратному к civil_from_days.
    let (y, m) = (year - (month <= 2) as i64, month);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;

    let seconds = days * 86400 + time[0] * 3600 + time[1] * 60 + time[2];
    if seconds < 0 { None } else { Some(seconds as u64) }
}

/// Номер месяца по трёхбуквенному английскому названию.
fn month_number(name: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    MONTHS
        .iter()
        .position(|m| m.eq_ignore_ascii_case(name))
        .map(|i| i as i64 + 1)
}

/// Поставить источнику паузу после ответа 429.
fn cool_down_source(source: &str, headers: &reqwest::header::HeaderMap) {
    cool_down_source_secs(source, retry_after_seconds(headers));
}

/// Пауза источника на заданное число секунд: без `Retry-After` (403 от
/// Cloudflare) заголовка нет, а передохнуть всё равно нужно.
fn cool_down_source_secs(source: &str, seconds: u64) {
    let until = std::time::Instant::now() + Duration::from_secs(seconds.clamp(1, 3600));
    if let Ok(mut guard) = REQUEST_COOLDOWN.lock() {
        guard.insert(source.to_string(), until);
    }
}

/// Источник сейчас отдыхает — запрашивать его бессмысленно.
fn source_is_cooling(source: &str) -> bool {
    let now = std::time::Instant::now();
    match REQUEST_COOLDOWN.lock() {
        Ok(mut guard) => {
            // Заодно вычищаем истёкшие паузы, чтобы карта не росла.
            guard.retain(|_, until| *until > now);
            guard.contains_key(source)
        }
        Err(_) => false,
    }
}

static RE_PAREN: Lazy<Regex> = Lazy::new(|| Regex::new(r"\([^()]*\)|\[[^\]]*\]").unwrap());
static RE_NON_WORD: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());
static RE_SPACES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static RE_BR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)<br\s*/?>").unwrap());
static RE_TAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
static RE_HEX_ENTITY: Lazy<Regex> = Lazy::new(|| Regex::new(r"&#x([0-9a-fA-F]+);").unwrap());
static RE_DEC_ENTITY: Lazy<Regex> = Lazy::new(|| Regex::new(r"&#(\d+);").unwrap());
static RE_SECTION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?m)^[ \t]*\[[^\]\n]+\][ \t]*$").unwrap());
static RE_YOU_MIGHT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?im)^[ \t]*You might also like[ \t]*$").unwrap());
static RE_TRAILING_SPACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[ \t]+\n").unwrap());
static RE_MANY_NEWLINES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\n{3,}").unwrap());
static RE_CURLY: Lazy<Regex> = Lazy::new(|| Regex::new(r"\{[^{}]*\}").unwrap());
static RE_PROD_BY: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\bprod\.?\s*by\b.*$").unwrap());
static RE_MIX_TAIL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\bmix\b.*$").unwrap());
static RE_PIPE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[|_]+").unwrap());
/// Расширение файла в названии: «cachalot.mp3» на Genius зовётся «cachalot»,
/// и с расширением поиск не находит ничего.
static RE_FILE_EXT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\.(mp3|wav|m4a|flac|ogg|aac|opus|webm)\b").unwrap()
});
static RE_DOUBLE_SPACES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s{2,}").unwrap());
static RE_DASH_SPLIT: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+[-–—]\s+").unwrap());
/// Слэшем склеивают несколько песен или название с исполнителем:
/// «RANE/ШИПЫ ONDA ANDAR», «Артист/Песня».
static RE_SLASH_SPLIT: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s*/\s*").unwrap());
/// Хвостовые метки вроде «#2016»: на LRCLIB и Genius их обычно нет.
static RE_HASHTAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:^|\s)#\S+").unwrap());
static RE_TAIL_WORDS: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\s*\b(remix|prod|edit|version|live|bootleg|mix|demo)\b.*$").unwrap()
});
/// Жанровая пометка в конце перезалива — дополнительный поисковый вариант,
/// а не замена исходного названия: песня сама может называться «Hardtekk».
static RE_STYLE_TAIL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\s+(?:hardtekk|hardstyle|tekk)\s*$").unwrap()
});
/// Усиление баса не меняет название песни и само по себе не меняет темп.
/// Снимаем только отдельную хвостовую пометку, сохраняя исходный вариант.
static RE_BASS_TAIL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\s+(?:bass\s*boost(?:ed)?|bassbust|бас+\s*буст(?:ед)?)\s*$").unwrap()
});
/// Скобочная пометка версии не должна исчезать при проверке оригинала.
static RE_GENIUS_VERSION_HINT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(?:version|версия|remix|ремикс|mix|edit|live|demo|cover|phonk|acoustic|instrumental|english|russian|belarusian|белорусски|английски|русски)\b").unwrap()
});

/// Приписки, которыми перезаливают трек с изменённым темпом или частотой.
///
/// Для таких версий караоке бессмысленно: LRC ищется по оригиналу, у
/// которого другая длительность, и строки разъезжаются со звуком. Текст
/// при этом ищем как обычно — он нужен.
static RE_TEMPO_MARK: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?ix)
        \s* [\(\[\{]\s*
        (?: speed\s*up | sped\s*up | speedup
          | slowed (?: \s+ (?: and | & | n ) \s* reverb | \s+ down | \s+ \+ )?
          | ultra \s+ slowed
          | super \s+ slowed
          | daycore
          | nightcore
          | reverb
          | bass \s+ boost (?: \s+ ed)?
          | bass \s+ boosted
          | 8d
          | \d+(?:\.\d+)?x
          | \d+\s*%
        )\s* [\)\]\}]
        | \s*\b(?:speed\s*up|sped\s*up|speedup|slowed|nightcore|daycore)\b
        ",
    )
    .unwrap()
});

/// Версии, у которых караоке заведомо разъедется со звуком.
///
/// Список намеренно узкий: только то, что реально меняет темп или ритм.
/// «Reverb», «bass boost», «8D» и множители вроде «1.2x» сами по себе темп не
/// трогают — тайминги оригинала к ним подходят, караоке включаем.
static RE_KARAOKE_UNSAFE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(
        r"(?ix)
        \b(?:
            slowed
          | daycore
          | nightcore
          | speed \s* up
          | sped \s* up
          | speedup
          | hyperpop
          | glitchcore
          | chopped \s* (?: and | & | n )? \s* screwed
        )\b
        ",
    )
    .unwrap()
});

/// Трек — переработанная версия (speed up, slowed, nightcore и т. п.).
///
/// У неё другой темп, поэтому тайминги оригинала не подходят: строки
/// караоке разъезжаются со звуком.
pub fn is_tempo_modified(title: &str) -> bool {
    RE_KARAOKE_UNSAFE.is_match(title)
}

/// Название без приписок про темп и частоту.
pub fn strip_tempo_marks(title: &str) -> String {
    let text = RE_TEMPO_MARK.replace_all(title, " ");
    let text = RE_DOUBLE_SPACES.replace_all(&text, " ");
    text.trim().trim_matches(|c| c == '-' || c == '–' || c == '—' || c == '_')
        .trim()
        .to_string()
}

/// Варианты названия без приписок про темп: «speed up» только мешает поиску.
pub fn strip_tempo_marks_all(title: &str) -> String {
    let text = strip_tempo_marks(title);
    if text.is_empty() {
        title.to_string()
    } else {
        text
    }
}
static RE_QUOTED: Lazy<Regex> = Lazy::new(|| Regex::new(r#"["'«]([^"'»\n]{2,80})["'»]"#).unwrap());
static RE_LABELLED: Lazy<Regex> = Lazy::new(|| Regex::new(
    r"(?i)(?:original|оригинал|source|lyrics|текст|слова)\s*[:\-—]\s*([^\n]{2,80})",
)
.unwrap());

/// Приводит название и имя артиста к сравнимому виду.
pub fn normalize_text(value: &str) -> String {
    let lowered = value.to_lowercase();
    // Русский и украинский тексты различаются только орфографией
    // («гимн украины» / «гімн україни»), а источники пишут название в любой
    // из них. Сравниваем без этих различий: українські «і», «ї» читаются как
    // русское «и», «є» — как «е», «ґ» — как «г». «ы» не трогаем: для русского
    // текста это отдельная буква, а украинское «україни» и так сходится к
    // русскому «украины».
    let folded: String = lowered
        .chars()
        .map(|ch| match ch {
            'і' | 'ї' => 'и',
            'є' => 'е',
            'ґ' => 'г',
            other => other,
        })
        .collect();
    let without_brackets = RE_PAREN.replace_all(&folded, " ");
    let only_words = RE_NON_WORD.replace_all(&without_brackets, " ");
    RE_SPACES.replace_all(&only_words, " ").trim().to_string()
}

/// Вариант normalize_text для сравнения двух записей, а не для поисковых
/// запросов: дополнительно сходит русское «ы» к «и». В запрос такое
/// отправлять нельзя («ШИПЫ» превратится в «шипи»), но при сопоставлении
/// «украины» и «украини» это одна и та же орфография одного слова.
fn normalize_for_match(value: &str) -> String {
    normalize_text(value).replace('ы', "и")
}

/// Кириллица в латиницу: страницы Genius часто озаглавлены транслитерацией
/// («Красавица» → «Krasavitsa», «Гуляю» → «Gulyayu»), и без такого варианта
/// русское название не совпадает ни с чем. Схема близка к той, которой
/// пользуется Genius: ц → ts, ч → ch, ш → sh, щ → shch, х → kh, ю → yu,
/// я → ya; твёрдый и мягкий знаки отбрасываются.
fn translit_ru(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut changed = false;

    for ch in value.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        let mapped = match lower {
            'а' => "a",
            'б' => "b",
            'в' => "v",
            'г' => "g",
            'д' => "d",
            'е' => "e",
            'ё' => "e",
            'ж' => "zh",
            'з' => "z",
            'и' => "i",
            'й' => "y",
            'к' => "k",
            'л' => "l",
            'м' => "m",
            'н' => "n",
            'о' => "o",
            'п' => "p",
            'р' => "r",
            'с' => "s",
            'т' => "t",
            'у' => "u",
            'ф' => "f",
            'х' => "kh",
            'ц' => "ts",
            'ч' => "ch",
            'ш' => "sh",
            'щ' => "shch",
            'ъ' => "",
            'ы' => "y",
            'ь' => "",
            'э' => "e",
            'ю' => "yu",
            'я' => "ya",
            'і' => "i",
            'ї' => "yi",
            'є' => "ye",
            'ґ' => "g",
            _ => {
                result.push(ch);
                continue;
            }
        };

        changed = true;
        result.push_str(mapped);
    }

    if changed {
        result
    } else {
        value.to_string()
    }
}

/// Число 0..999 словами: «4» → «четыре», «30» → «тридцать».
fn spell_number_ru(part: &str) -> Option<String> {
    const UNITS: [&str; 10] = [
        "ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять",
    ];
    const TEENS: [&str; 10] = [
        "десять",
        "одиннадцать",
        "двенадцать",
        "тринадцать",
        "четырнадцать",
        "пятнадцать",
        "шестнадцать",
        "семнадцать",
        "восемнадцать",
        "девятнадцать",
    ];
    const TENS: [&str; 10] = [
        "", "", "двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят", "семьдесят",
        "восемьдесят", "девяносто",
    ];
    const HUNDREDS: [&str; 10] = [
        "", "сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот", "семьсот",
        "восемьсот", "девятьсот",
    ];

    let value: u32 = part.parse().ok()?;
    if value > 999 {
        return None;
    }

    let mut out: Vec<&str> = Vec::new();
    let hundreds = (value / 100) as usize;
    let rest = (value % 100) as usize;
    if hundreds > 0 {
        out.push(HUNDREDS[hundreds]);
    }
    if (10..20).contains(&rest) {
        out.push(TEENS[rest - 10]);
    } else {
        let tens = rest / 10;
        let units = rest % 10;
        if tens > 0 {
            out.push(TENS[tens]);
        }
        if units > 0 || out.is_empty() {
            out.push(UNITS[units]);
        }
    }

    Some(out.join(" "))
}

/// «4.30», «4:30», «4-30» → «четыре тридцать»; одиночное число — тоже.
///
/// Название-число не совпадает с записанным словами («4 30» против «четыре
/// тридцать») ни по одному слову, поэтому запись оригинала («Четыре тридцать»
/// Violetta Sokolova для ремикса «4.30 (hardstyle remix)») не находилась вовсе.
fn spelled_number_variant(title: &str) -> Option<String> {
    let normalized = normalize_text(title);
    let mut parts: Vec<&str> = Vec::new();

    for word in normalized.split(' ') {
        if word.chars().all(|c| c.is_ascii_digit()) {
            parts.push(word);
            if parts.len() == 2 {
                break;
            }
        } else {
            break;
        }
    }

    if parts.is_empty() {
        return None;
    }

    let mut words: Vec<String> = Vec::new();
    for part in &parts {
        words.push(spell_number_ru(part)?);
    }

    let spelled = words.join(" ");
    let digits = parts.join(" ");
    if spelled == digits {
        return None;
    }
    Some(spelled)
}

/// Та же песня, если название записи — это число из нашего названия словами.
///
/// «4.30 (hardstyle remix)» и «Четыре тридцать» — одна песня, хотя общих слов
/// нет. Считаем эквивалент только по числу в начале названия: ремикс того же
/// трека обычно сохраняет и текст, и структуру.
fn numeral_equivalent(want_title: &str, track_title: &str) -> bool {
    let Some(spelled) = spelled_number_variant(want_title) else {
        return false;
    };
    let track = normalize_text(track_title);
    // Только точное совпадение: «Четыре тридцать» ✓, «Четыре тридцать
    // (Four Thirty)» после нормализации тоже точное. Префикс «восемь» из
    // «8 миля» не должен ловить чужую «Восемь миля».
    !track.is_empty() && track == spelled
}

/// Декодирует HTML-сущности, которые Genius использует в текстах.
pub fn decode_html_entities(text: &str) -> String {
    let text = RE_HEX_ENTITY.replace_all(text, |caps: &regex::Captures| {
        match u32::from_str_radix(&caps[1], 16).ok().and_then(char::from_u32) {
            Some(ch) => ch.to_string(),
            None => String::new(),
        }
    });

    let text = RE_DEC_ENTITY.replace_all(&text, |caps: &regex::Captures| {
        match caps[1].parse::<u32>().ok().and_then(char::from_u32) {
            Some(ch) => ch.to_string(),
            None => String::new(),
        }
    });

    text.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
        .replace("&laquo;", "«")
        .replace("&raquo;", "»")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Вырезает блоки `<div data-lyrics-container="true">…</div>`.
///
/// Внутри контейнера бывают вложенные div, поэтому считаем глубину тегов.
fn extract_genius_lyrics(html: &str) -> String {
    let marker = "data-lyrics-container=\"true\"";
    let mut chunks: Vec<String> = Vec::new();
    let mut from = 0usize;

    while let Some(start) = html[from..].find(marker) {
        let start = from + start;
        let Some(tag_start) = html[..start].rfind("<div") else {
            break;
        };

        let mut depth = 0i32;
        let mut i = tag_start;
        let mut end = None;

        while i < html.len() {
            let open = html[i..].find("<div").map(|p| i + p);
            let close = html[i..].find("</div>").map(|p| i + p);

            let Some(close) = close else {
                break;
            };

            match open {
                Some(open) if open < close => {
                    depth += 1;
                    i = open + 4;
                }
                _ => {
                    depth -= 1;
                    i = close + 6;
                    if depth == 0 {
                        end = Some(close + 6);
                        break;
                    }
                }
            }
        }

        let Some(end) = end else {
            break;
        };

        // Маркер может оказаться не внутри <div> (например, в <span> после
        // уже закрытого div): тогда end <= start. Без проверки from не
        // сдвигался бы, и цикл находил бы тот же маркер бесконечно.
        if end <= start {
            from = start + marker.len();
            continue;
        }

        chunks.push(html[tag_start..end].to_string());
        from = end;
        // Защита от огромного числа блоков в подсунутом HTML.
        if chunks.len() >= 64 {
            break;
        }
    }

    let mut text = chunks.join("\n");
    text = RE_BR.replace_all(&text, "\n").to_string();
    text = RE_TAG.replace_all(&text, "").to_string();
    text = decode_html_entities(&text);

    // Перед текстом Genius печатает «N Contributors… Read More».
    if let Some(first) = RE_SECTION.find(&text) {
        if first.start() > 0 {
            text = text[first.start()..].to_string();
        }
    } else if let Some(read_more) = text.find("Read More") {
        if read_more < 800 {
            if let Some(line_end) = text[read_more..].find('\n') {
                text = text[read_more + line_end + 1..].to_string();
            }
        }
    }

    let text = RE_YOU_MIGHT.replace_all(&text, "");
    let text = RE_TRAILING_SPACE.replace_all(&text, "\n");
    let text = RE_MANY_NEWLINES.replace_all(&text, "\n\n");

    text.trim().to_string()
}

/// Убирает из названия приписки, которыми перезаливают треки.
pub fn clean_title(title: &str) -> String {
    let text = RE_PAREN.replace_all(title, " ");
    let text = RE_CURLY.replace_all(&text, " ");
    let text = RE_FILE_EXT.replace_all(&text, " ");
    let text = RE_PROD_BY.replace_all(&text, " ");
    let text = RE_MIX_TAIL.replace_all(&text, " ");
    let text = RE_PIPE.replace_all(&text, " ");
    let text = RE_DOUBLE_SPACES.replace_all(&text, " ");
    text.trim().to_string()
}

/// Варианты названия: исходное, очищенное, часть после тире и без хвоста.
pub fn title_variants(title: &str) -> Vec<String> {
    let mut variants: Vec<String> = Vec::new();
    let mut add = |value: String| {
        let trimmed = value.trim();
        if trimmed.chars().count() > 1 && !variants.iter().any(|v| v == trimmed) {
            variants.push(trimmed.to_string());
        }
    };

    add(title.to_string());

    let cleaned = clean_title(title);
    add(cleaned.clone());
    add(RE_STYLE_TAIL.replace(&cleaned, "").trim().to_string());
    add(RE_BASS_TAIL.replace(&cleaned, "").trim().to_string());

    // Украинская орфография: «Гимн УКРАИНЫ» на LRCLIB лежит как
    // «Гімн України», и поиск по русской записи его не находит. Вариант
    // ставим сразу после чистого названия — раньше мусорных запросов
    // по отдельным словам, чтобы он успевал внутри бюджета караоке.
    if let Some(ua) = ukrainian_variant(&cleaned) {
        add(ua);
    }

    // «Артист - Песня»: песня обычно после тире.
    let parts: Vec<&str> = RE_DASH_SPLIT.split(&cleaned).collect();
    if parts.len() > 1 {
        add(parts[parts.len() - 1].to_string());
        add(parts[0].to_string());
    }

    // Дефис без пробелов — тот же случай, но записанный слитно:
    // «sometimes-mattyeux, princess chelsea». Без этой развилки в вариантах
    // нет ни «sometimes», ни «mattyeux», LRCLIB ищет только целую строку
    // (такого названия у него нет) и тайминги не находятся вовсе.
    if let Some((before, after)) = cleaned.split_once('-') {
        add(before.trim().to_string());
        add(after.trim().to_string());
    }

    // Хвост вроде «remix», «prod», «live», «bootleg».
    add(RE_TAIL_WORDS.replace_all(&cleaned, "").trim().to_string());

    // «(speed up)», «slowed + reverb» и подобное: версия другого трека,
    // текст тот же, а приписка только мешает поиску.
    add(strip_tempo_marks_all(&cleaned));

    let without_tempo = strip_tempo_marks_all(&cleaned);
    let stripped_parts: Vec<&str> = RE_DASH_SPLIT.split(&without_tempo).collect();
    if stripped_parts.len() > 1 {
        add(stripped_parts[stripped_parts.len() - 1].to_string());
        add(stripped_parts[0].to_string());
    }

    // Слэш и хвостовые метки: «RANE/ШИПЫ ONDA ANDAR #2016» на LRCLIB лежит
    // как «RANE — ONDA ANDAR», и целиком такое название не находится.
    add(RE_HASHTAG.replace_all(&without_tempo, "").trim().to_string());

    for piece in RE_SLASH_SPLIT.split(&without_tempo) {
        let piece = RE_HASHTAG.replace_all(piece, "");
        add(piece.trim().to_string());
    }

    // Каждое слово отдельно: по названию из одного слова LRCLIB и Genius
    // ищут гораздо лучше, чем по склейке из нескольких.
    for piece in RE_SLASH_SPLIT.split(&without_tempo) {
        for word in RE_HASHTAG.replace_all(piece, "").split_whitespace() {
            if word.chars().count() >= 4 {
                add(word.trim_matches(|c: char| !c.is_alphanumeric()).to_string());
            }
        }
    }

    // Транслитерация кириллицы: «Anguish - Красавица» на Genius лежит как
    // «ANGUISH — Krasavitsa (Remix)». Вариант добавляем в конец, чтобы он не
    // отнимал место у обычных запросов.
    drop(add);

    // «4.30» → «четыре тридцать»: на LRCLIB и Genius такие песни лежат под
    // названием словами, и без этого варианта оригинал не находится вовсе.
    if let Some(spelled) = spelled_number_variant(title) {
        let trimmed = spelled.trim();
        if trimmed.chars().count() > 1 && !variants.iter().any(|v| v == trimmed) {
            variants.push(trimmed.to_string());
        }
    }

    let transliterated: Vec<String> = variants
        .iter()
        .filter(|value| value.chars().any(|c| c.is_alphabetic() && !c.is_ascii()))
        .map(|value| translit_ru(value))
        .collect();

    for value in transliterated {
        let trimmed = value.trim();
        if trimmed.chars().count() > 1 && !variants.iter().any(|v| v == trimmed) {
            variants.push(trimmed.to_string());
        }
    }

    variants
}

/// Варианты имени артиста: без скобок и приписок.
pub fn artist_variants(artist: &str) -> Vec<String> {
    let mut variants: Vec<String> = Vec::new();
    let mut add = |value: String| {
        let trimmed = value.trim();
        // Звёздочки, точки и прочие заглушки («*») артистом не считаем:
        // с ними LRCLIB не находит ничего.
        let has_letters = trimmed.chars().any(|c| c.is_alphanumeric());
        if trimmed.chars().count() > 1 && has_letters && !variants.iter().any(|v| v == trimmed) {
            variants.push(trimmed.to_string());
        }
    };

    add(artist.to_string());
    add(RE_PAREN.replace_all(artist, " ").trim().to_string());

    variants
}

/// Исполнители, перечисленные в самом названии перед дефисом:
/// «LONOWN, Asenssia - addiction» → «LONOWN, Asenssia», «LONOWN», «Asenssia».
///
/// Перезаливы SoundCloud часто теряют исполнителя из тега (там ник
/// загрузчика), но сохраняют его в названии. Точка входа — только явный
/// список из нескольких имён: «Песня - Артист» так не выглядит, а запрос
/// по названию песни как по артисту только сжигает лимит.
fn artists_from_credits(title: &str) -> Vec<String> {
    let Some((head, _)) = title.split_once(" - ") else {
        return Vec::new();
    };

    let head = head.trim();
    if head.is_empty() || head.chars().count() > 60 {
        return Vec::new();
    }

    let lowered = head.to_lowercase();
    let multiple = head.contains(',') || head.contains('&') || lowered.contains(" x ");
    if !multiple {
        return Vec::new();
    }

    let mut result = vec![head.to_string()];
    for part in head.split([',', '&']) {
        let part = part.trim();
        if part.chars().count() >= 2 && !result.iter().any(|v| v == part) {
            result.push(part.to_string());
        }
    }

    result
}

/// Исполнитель, названный прямо в названии трека: «RANE/ШИПЫ ONDA ANDAR
/// #2016» → «шипы onda andar», «Песня - Артист» → «артист». Нужно, чтобы
/// короткий запрос вроде «RANE» не подхватывал чужую песню с тем же словом,
/// но другим исполнителем (Genius по слову «RANE» отдаёт «Rane — Anastasija»).
/// Работает по сырому названию: разделители «/» и «-» нормализация уже
/// убрала бы.
fn artist_from_title(title: &str) -> Option<String> {
    let text = title.trim();
    if text.is_empty() {
        return None;
    }

    // Часть после слэша: коллабы и перезаливы часто пишут так.
    if let Some(after) = text.split('/').nth(1) {
        let cleaned = strip_tempo_marks_all(&RE_HASHTAG.replace_all(after, "").to_string());
        let cleaned = clean_title(&cleaned);
        let cleaned = normalize_text(&cleaned);
        if cleaned.chars().count() >= 4 {
            return Some(cleaned);
        }
    }

    // Часть после последнего тире: «Песня - Артист» или «Артист - Песня».
    if let Some((_, after)) = text.rsplit_once('-') {
        let cleaned = strip_tempo_marks_all(after);
        let cleaned = clean_title(&cleaned).trim().to_string();
        let cleaned = normalize_text(&cleaned);
        if cleaned.chars().count() >= 4
            && !cleaned
                .split_whitespace()
                .any(|w| w == "feat" || w == "ft")
        {
            return Some(cleaned);
        }
    }

    None
}

/// Латинское название песни в начале трека и русское пояснение после него:
/// «Superfresh Деньги падают с небес (larp vers)» → «superfresh».
///
/// Перезаливы пишут так часто: латиницей само название, а следом перевод
/// припева или пометка версии. Genius хранит только название («SUPERFRESH»
/// от ELLA), слов русского хвоста там нет вовсе, и обычное сравнение слов
/// даёт слабое совпадение — текст не находится.
///
/// Возвращаем первое слово, только если остаток названия действительно
/// русский: иначе «truth yandere^^ (ultra slowed)» тоже прошёл бы.
fn latin_prefix_of_title(title: &str) -> Option<String> {
    let normalized = normalize_text(title);
    let mut words = normalized.split_whitespace();
    let first = words.next()?;

    // Название латиницей: «superfresh», «VHS», «Super Mario».
    if first.chars().count() < 4 || !first.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }

    let mut cyrillic = 0;
    let mut latin = 0;
    for word in words {
        for ch in word.chars() {
            if ch.is_ascii_alphabetic() {
                latin += 1;
            } else if ch.is_alphabetic() {
                cyrillic += 1;
            }
        }
    }

    // Пояснение должно быть в основном русским. Короткая латинская пометка
    // версии («prod», «remix») не мешает — после нормализации скобки уже
    // отброшены, поэтому хвост вроде «larp vers» сюда не попадает.
    if cyrillic < 6 || latin >= cyrillic {
        return None;
    }

    Some(first.to_string())
}

/// Исполнители, названные в самом названии трека: «sometimes-mattyeux,
/// princess chelsea» → «mattyeux», «princess chelsea».
///
/// Отличие от `artist_from_title`: там имя склеивается в одну строку без
/// запятых, и для LRCLIB такой запрос ничего не находит. Здесь участники
/// возвращаются по отдельности, чтобы искать по каждому.
fn artists_from_title(title: &str) -> Vec<String> {
    let raw = title.trim();
    if raw.is_empty() {
        return Vec::new();
    }

    // Часть после дефиса или слэша — там перезаливы пишут исполнителя.
    let tail = raw
        .rsplit_once('-')
        .map(|(_, after)| after)
        .or_else(|| raw.split('/').nth(1))
        .unwrap_or("");

    let mut result: Vec<String> = Vec::new();
    for part in artist_parts(tail) {
        if part.chars().count() >= 3 && !result.contains(&part) {
            result.push(part);
        }
    }
    result
}

/// Кандидаты названия из описания трека.
fn title_candidates_from_description(description: &str) -> Vec<String> {
    if description.trim().is_empty() {
        return Vec::new();
    }

    let text = description.trim();
    if text.chars().count() > 800 {
        return Vec::new();
    }

    let mut result: Vec<String> = Vec::new();
    let mut add = |value: String| {
        let trimmed = value
            .trim()
            .trim_matches(|c| c == '"' || c == '\'' || c == '«' || c == '»');
        let len = trimmed.chars().count();
        if len > 2 && len < 120 && !result.iter().any(|v| v == trimmed) {
            result.push(trimmed.to_string());
        }
    };

    for caps in RE_QUOTED.captures_iter(text) {
        add(caps[1].to_string());
    }

    for caps in RE_LABELLED.captures_iter(text) {
        add(caps[1].to_string());
    }

    let first_line = text.split('\n').next().unwrap_or("").trim().to_string();
    if !first_line.is_empty()
        && first_line.chars().count() <= 80
        && !first_line.chars().take(40).any(|c| c == '.' || c == '!' || c == '?')
    {
        add(first_line);
    }

    result.truncate(4);
    result
}

/// Два слова отличаются не больше чем на одну опечатку.
///
/// Перезаливы часто содержат опечатки в названии («Офицантка» вместо
/// «Официантка»), и строгое сравнение такие треки не находит. Допускаем
/// одну вставку, удаление или замену символа — но только для слов от пяти
/// букв, иначе «дом» и «дым» станут одним словом.
fn words_similar(a: &str, b: &str) -> bool {
    one_typo_apart(a, b, 5)
}

/// Одна опечатка в слове имени артиста.
///
/// В названиях перезаливов имя исполнителя часто искажено: «ondra adar -
/// cachalot.mp3» вместо «ONDA ANDAR — cachalot». Короткие псевдонимы — это
/// обычно четыре буквы, и порог в пять букв такое имя не ловит. Послабление
/// действует только для имён: в названиях оно склеивало бы разные песни.
fn artist_word_similar(a: &str, b: &str) -> bool {
    one_typo_apart(a, b, 4)
}

/// Слова отличаются не больше чем на одну вставку, удаление или замену.
///
/// `min_short` — минимальная длина более короткого слова: короткие слова
/// сравниваем строго, иначе «дом» и «дым» станут одним словом.
fn one_typo_apart(a: &str, b: &str, min_short: usize) -> bool {
    if a == b {
        return true;
    }

    let left: Vec<char> = a.chars().collect();
    let right: Vec<char> = b.chars().collect();
    let (long, short) = if left.len() >= right.len() {
        (&left, &right)
    } else {
        (&right, &left)
    };

    if short.len() < min_short || long.len() - short.len() > 1 {
        return false;
    }

    // Расстояние Левенштейна с ранним выходом: больше одной правки не нужно.
    let mut prev: Vec<usize> = (0..=short.len()).collect();
    let mut current = vec![0usize; short.len() + 1];

    for (i, lc) in long.iter().enumerate() {
        current[0] = i + 1;
        let mut row_min = current[0];

        for (j, sc) in short.iter().enumerate() {
            let cost = usize::from(lc != sc);
            let value = (prev[j] + cost).min(prev[j + 1] + 1).min(current[j] + 1);
            current[j + 1] = value;
            row_min = row_min.min(value);
        }

        if row_min > 1 {
            return false;
        }

        std::mem::swap(&mut prev, &mut current);
    }

    prev[short.len()] <= 1
}

/// Слова, которые в теге артиста отделяют одного исполнителя от другого.
const ARTIST_JOIN_WORDS: [&str; 9] = [
    "feat", "ft", "featuring", "x", "х", "і", "и", "and", "with",
];

/// Отдельные исполнители внутри тега: «k0vertessence; B4YLUm» → два имени.
///
/// Нормализация стирает запятые и амперсанды, поэтому делим по сырой строке.
/// «city» в «Gorgon City» остаётся частью имени: это не второй исполнитель,
/// и «gorgon» не должен считаться совпадением с «gorgon city».
fn artist_parts(artist: &str) -> Vec<String> {
    let text = RE_PAREN.replace_all(artist, " ").to_lowercase();

    let mut parts: Vec<String> = Vec::new();

    for chunk in text.split(|c: char| matches!(c, ',' | ';' | '&' | '/' | '+' | '|' | '·' | '×'))
    {
        let mut current: Vec<String> = Vec::new();

        for word in chunk.split_whitespace() {
            let word = normalize_text(word);
            if word.is_empty() {
                continue;
            }

            if ARTIST_JOIN_WORDS.contains(&word.as_str()) {
                if !current.is_empty() {
                    parts.push(current.join(" "));
                    current.clear();
                }
            } else {
                current.push(word);
            }
        }

        if !current.is_empty() {
            parts.push(current.join(" "));
        }
    }

    parts
}

/// Совпадают ли имена исполнителей.
///
/// Сравнение строгое: «gorgon» и «gorgon city» — разные артисты, хотя одно
/// имя целиком входит в другое. Совпадением считаем:
///  * полностью одинаковые имена;
///  * общего участника коллаборации («k0vertessence» ↔ «k0vertessence; B4YLUm»);
///  * одну опечатку при одинаковом числе слов.
fn artist_names_match(left: &str, right: &str) -> bool {
    let left_norm = normalize_text(left);
    let right_norm = normalize_text(right);

    if left_norm.is_empty() || right_norm.is_empty() {
        return false;
    }
    if left_norm == right_norm {
        return true;
    }

    let left_parts = artist_parts(left);
    let right_parts = artist_parts(right);

    if left_parts
        .iter()
        .any(|a| right_parts.iter().any(|b| a == b))
    {
        return true;
    }

    // Одна опечатка в имени. Число слов должно совпадать: иначе «gorgon»
    // и «gorgon city» прошли бы как опечатка.
    let same_words = |a: &str, b: &str| {
        let a_words: Vec<&str> = a.split(' ').filter(|w| !w.is_empty()).collect();
        let b_words: Vec<&str> = b.split(' ').filter(|w| !w.is_empty()).collect();
        a_words.len() == b_words.len()
            && a_words
                .iter()
                .zip(b_words.iter())
                .all(|(a, b)| words_similar(a, b))
    };

    same_words(&left_norm, &right_norm)
        || left_parts
            .iter()
            .any(|a| right_parts.iter().any(|b| same_words(a, b)))
}

/// Слитное название из соседних коротких слов: «bye bye» → «byebye».
/// Не склеиваем произвольные длинные слова или части ника исполнителя.
fn compact_title_matches(raw_title: &str, song_title: &str) -> bool {
    if !(6..=12).contains(&song_title.len())
        || !song_title.chars().all(|c| c.is_ascii_alphabetic())
    {
        return false;
    }
    // Содержимое скобок — пояснение, не название. Удаляем его, оставляя
    // разделитель: два «bye» по разные стороны скобок не станут соседями.
    let mut outside = String::new();
    let mut depth = 0usize;
    for c in raw_title.chars() {
        match c {
            '(' | '[' | '{' => {
                if depth == 0 { outside.push('|'); }
                depth += 1;
            }
            ')' | ']' | '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 { outside.push('|'); }
            }
            _ if depth == 0 => outside.push(c),
            _ => {}
        }
    }
    outside.split(|c: char| matches!(c, '/' | '-' | '–' | '—' | '|'))
        .any(|piece| {
            let normalized = normalize_text(piece);
            let words: Vec<&str> = normalized.split_whitespace().collect();
            (2..=4).any(|count| {
                words.windows(count).any(|window| {
                    window.iter().all(|word| {
                        (2..=3).contains(&word.len()) && word.chars().all(|c| c.is_ascii_alphabetic())
                    }) && window.concat() == song_title
                })
            })
        })
}

/// Искажённый стилизованный ник, явно указанный в названии перезалива.
/// Буквенную основу и цифровой суффикс сравниваем отдельно: не даём
/// «emosl4t123» совпасть с «emoslut666» только за счёт похожих букв.
/// Используется только вместе с точным компактным названием песни.
fn stylized_artist_word_matches(left: &str, right: &str) -> bool {
    let split = |word: &str| -> Option<(String, String)> {
        if !word.chars().all(|c| c.is_ascii_alphanumeric()) {
            return None;
        }
        let stem = word.trim_end_matches(|c: char| c.is_ascii_digit());
        let suffix = &word[stem.len()..];
        if stem.len() < 6 || suffix.len() < 3 {
            return None;
        }
        let mut decoded = String::new();
        for c in stem.chars() {
            decoded.push(match c {
                '0' => 'o', '1' => 'i', '3' => 'e', '4' => 'a',
                '5' => 's', '7' => 't',
                c if c.is_ascii_alphabetic() => c,
                _ => return None,
            });
        }
        Some((decoded, suffix.to_string()))
    };
    let (Some((left_stem, left_suffix)), Some((right_stem, right_suffix))) =
        (split(left), split(right))
    else {
        return false;
    };
    left_suffix.len() == right_suffix.len()
        && one_typo_apart(&left_suffix, &right_suffix, 3)
        && one_typo_apart(&left_stem, &right_stem, 6)
}

/// Перевод может быть приписан исходному артисту, а не Genius Translations.
/// Проверяем пометки в скобках и суффикс URL, не само слово в имени песни.
fn genius_translation_page(song: &Value) -> bool {
    let title = song.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let url = song.get("url").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
    RE_PAREN.find_iter(title).any(|part| {
        let part = part.as_str().to_lowercase();
        part.split(|c: char| !c.is_alphanumeric())
            .any(|word| GENIUS_TRANSLATION_MARKERS.contains(&word))
    }) || GENIUS_TRANSLATION_MARKERS.iter().any(|marker| {
        if !url.ends_with(&format!("-{marker}-lyrics")) {
            return false;
        }
        // «Lost in Translation» — самостоятельная песня. Метка URL должна
        // добавлять перевод к названию, а не повторять его последнее слово.
        let normalized_title = normalize_text(title);
        if normalized_title.split_whitespace().last() != Some(*marker) {
            return true;
        }
        let title_mentions = normalized_title.split_whitespace().filter(|word| word == marker).count();
        let artist = song.get("primary_artist").and_then(|a| a.get("name"))
            .and_then(|name| name.as_str()).unwrap_or("");
        let artist_mentions = normalize_text(artist).split_whitespace().filter(|word| word == marker).count();
        let url_mentions = url.rsplit('/').next().unwrap_or("").split('-')
            .filter(|word| word == marker).count();
        url_mentions > title_mentions + artist_mentions
    })
}

/// Насколько результат поиска похож на нужный трек.
fn score_genius_song(song: &Value, titles: &[String], artists: &[String]) -> i32 {
    let raw_song_title = song
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let raw_song_artist = song
        .get("primary_artist")
        .and_then(|a| a.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or("");
    let song_title = normalize_text(song.get("title").and_then(|v| v.as_str()).unwrap_or(""));
    let song_artist = normalize_text(raw_song_artist);

    if song_title.is_empty() || song_artist.is_empty() {
        return -100;
    }

    let want_titles: Vec<String> = titles.iter().map(|t| normalize_text(t)).filter(|t| !t.is_empty()).collect();
    let want_artists: Vec<String> = artists.iter().map(|a| normalize_text(a)).filter(|a| !a.is_empty()).collect();

    // Исполнитель, названный в самом названии трека («RANE/ШИПЫ ONDA ANDAR
    // #2016» → «шипы onda andar»). Если Genius вернул другого артиста —
    // короткое совпадение названия (одно слово) нельзя считать уверенным,
    // иначе «RANE» подхватывает чужую «Rane — Anastasija».
    let title_artist = titles
        .first()
        .and_then(|t| artist_from_title(t))
        .map(|a| normalize_text(&a))
        .filter(|a| !a.is_empty());
    let artist_consistent = title_artist
        .as_ref()
        .map(|ta| artist_names_match(raw_song_artist, ta))
        .unwrap_or(true);

    // Исполнитель записи совпал с кем-то из известных нам имён (тег трека
    // или его вариант). Это главный признак, что песня та же.
    let artist_matched = artists
        .iter()
        .any(|want_artist| artist_names_match(raw_song_artist, want_artist));

    // Перевод, отмеченный страницей, не подменяет оригинал даже тогда,
    // когда Genius приписал его тому же исполнителю.
    if genius_translation_page(song) {
        return -100;
    }
    // Отдельные каталоги переводов — только при явном запросе этого артиста.
    let is_translation = song_artist.starts_with("genius ")
        && GENIUS_TRANSLATION_MARKERS
            .iter()
            .any(|marker| song_artist.contains(marker));
    if is_translation && !want_artists.iter().any(|a| a == &song_artist) {
        return -100;
    }

    let title_score = |want_title: &str| -> i32 {
        if want_title.is_empty() {
            return 0;
        }
        if song_title == want_title {
            return 10;
        }

        let words: Vec<&str> = want_title.split(' ').filter(|w| w.chars().count() > 2).collect();
        if words.is_empty() || want_title.chars().count() < 5 {
            return 0;
        }

        // Название из одного слова («Официантка»): сравниваем с любым словом
        // в названии на Genius — там бывает и перевод в скобках. Поправка на
        // опечатку нужна: в перезаливах название часто искажено.
        if words.len() == 1 {
            let song_words: Vec<&str> = song_title.split(' ').collect();
            let hit = song_words.iter().any(|sw| words_similar(sw, words[0]));
            return if hit { 6 } else { 0 };
        }

        if want_title.chars().count() < 8 {
            return 0;
        }

        if song_title.contains(want_title) || want_title.contains(&song_title) {
            return 6;
        }

        // Сравниваем слова по отдельности: так ловятся опечатки в названии
        // («Офицантка» ↔ «Официантка») и лишние слова с одной стороны.
        let song_words: Vec<&str> = song_title.split(' ').filter(|w| !w.is_empty()).collect();
        let matched = words
            .iter()
            .filter(|w| song_words.iter().any(|sw| words_similar(sw, w)))
            .count();

        if matched >= 2 && matched as f32 / words.len() as f32 >= 0.5 {
            // Полное совпадение по словам (с точностью до опечатки) — почти
            // наверняка та же песня.
            if matched == words.len() && words.len() >= 2 {
                return 6;
            }
            return 3;
        }

        0
    };

    let artist_score = |want_artist: &str| -> i32 {
        if want_artist.is_empty() || song_artist.is_empty() {
            return 0;
        }
        if normalize_text(want_artist) == song_artist {
            return 8;
        }
        if artist_names_match(raw_song_artist, want_artist) {
            return 4;
        }
        0
    };

    // Название и артист складываются: точное совпадение обоих — сильнее,
    // чем любого по отдельности. Раньше брался максимум, и чужая песня с
    // точным названием весила столько же, сколько верная пара «название +
    // артист», а при равном счёте побеждала та, что попалась раньше.
    // «4.30 (hardstyle remix)» и «Четыре тридцать (Four Thirty)» — одна
    // песня: число на Genius записано словами.
    let numeral_eq = titles
        .first()
        .map(|t| numeral_equivalent(t, raw_song_title))
        .unwrap_or(false);

    // «Superfresh Деньги падают с небес (larp vers)»: страница Genius названа
    // ровно первым словом трека, а остальные слова — русское пояснение,
    // которого на странице нет. Это точное название, а не совпадение по
    // общему слову.
    let title_prefix = titles
        .first()
        .and_then(|title| latin_prefix_of_title(title));
    let prefix_paged = title_prefix
        .as_ref()
        .is_some_and(|prefix| &song_title == prefix);

    let compact_title = titles.first()
        .is_some_and(|title| compact_title_matches(title, &song_title));

    let title_best = if numeral_eq || prefix_paged || compact_title {
        10
    } else {
        want_titles
            .iter()
            .map(|want_title| title_score(want_title))
            .max()
            .unwrap_or(0)
    };
    let artist_best = artists.iter().map(|a| artist_score(a)).max().unwrap_or(0);
    let mut score = title_best + artist_best;

    // Артист на Genius назван словами сырого названия SoundCloud-трека
    // («миномет нежеголь(The mortar)» → «Нежеголь (Nezhegol)»): сильный
    // признак, что запись правильная, ведь тег артиста часто содержит
    // ник загрузившего, а не настоящего исполнителя. Без этой поправки
    // чужая песня с тем же названием («Миномёт» другого исполнителя)
    // обгоняет верную: у неё точное совпадение слова, у верной — лишь
    // частичное, а якорь по артисту у никого не срабатывает.
    // Сравнение по словам через words_similar ловит и транслит, и опечатки:
    // «Нежеголь (Nezhegol)» ↔ «нежеголь» из названия.
    //
    // Бонус работает только когда название уже хоть как-то совпало. Иначе
    // «The Temptations — My Girl» проходила бы на трек с названием
    // «temptation»: имя группы похоже на слово из названия, а сама песня —
    // совсем другая.
    let mut artist_named_in_title = false;
    {
        let raw_title = titles.first().map(|t| normalize_text(t)).unwrap_or_default();
        let title_words: Vec<&str> = raw_title
            .split(' ')
            .filter(|w| w.chars().count() >= 4)
            .collect();
        let artist_single_word = song_artist.split_whitespace().count() == 1;
        let artist_words: Vec<&str> = song_artist
            .split(' ')
            .filter(|w| w.chars().count() >= 4)
            .collect();

        if !title_words.is_empty() && !artist_words.is_empty() && title_best > 0 {
            let matched = artist_words
                .iter()
                .filter(|aw| title_words.iter().any(|tw| {
                    if compact_title {
                        artist_single_word && (tw == *aw
                            || stylized_artist_word_matches(tw, aw)
                            || (!tw.chars().any(|c| c.is_ascii_digit())
                                && !aw.chars().any(|c| c.is_ascii_digit())
                                && artist_word_similar(tw, aw)))
                    } else {
                        artist_word_similar(tw, aw)
                    }
                }))
                .count();
            if matched as f32 / artist_words.len() as f32 >= 0.5 {
                score += 8;
                artist_named_in_title = true;
            }
        }
    }

    // Обратное покрытие: все значимые слова названия страницы есть в нашем
    // названии («Song of the Beetles» целиком внутри «ONDA ANDAR song of
    // beetles #2016 …»). Перезаливы подменяют и название, и исполнителя —
    // но чужой странице нельзя «вложиться» в наше название целиком.
    // Одно слово не считаем: слишком общее («Girl», «Beetles»).
    let page_words: Vec<&str> = song_title
        .split(' ')
        .filter(|w| w.chars().count() >= 4)
        .collect();
    let reverse_covered = {
        let raw_title = titles.first().map(|t| normalize_text(t)).unwrap_or_default();
        let title_words: Vec<&str> = raw_title
            .split(' ')
            .filter(|w| w.chars().count() >= 4)
            .collect();
        page_words.len() >= 2
            && page_words
                .iter()
                .all(|pw| title_words.iter().any(|tw| words_similar(tw, pw)))
    };
    if reverse_covered {
        score += 6;
        artist_named_in_title = true;
    }

    // Название в треке называет исполнителя («…/… ONDA ANDAR»), а у записи
    // Genius — чужой. Короткое совпадение в одно слово («RANE») тогда не
    // должно давать «уверенный» балл: это другая песня. Жёстко режем ниже
    // порога приёма (4): такой результат не должен побеждать LRCLIB, где
    // лежит верная запись.
    if !artist_consistent && score < 13 {
        score = score.min(3);
    }

    // Без совпадения артиста держаться можно только за сильное название.
    //  * Однословное «GLUTTONY» есть у десятков исполнителей, а «temptation»
    //    от Gorgon City — не «temptation» от gorgon. Даже точная длительность
    //    не делает такую запись верной.
    //  * Название покрывает половину слов трека или меньше — скорее всего,
    //    найдена другая песня с общим словом («Truth» внутри «truth yandere»).
    // Исключения — артист назван в названии трека: это обычные перезаливы,
    // где в теге загрузчика стоит ник, а настоящий исполнитель в названии.
    let artist_confident = artist_matched
        || artist_named_in_title
        || numeral_eq
        // Название страницы — ровно латинское название из трека, остальное
        // русское пояснение: сравнивать больше нечего, артиста в данных
        // перезалива нет вовсе.
        || prefix_paged
        || (title_artist.is_some() && artist_consistent);

    if !artist_confident {
        let raw_title = titles
            .first()
            .map(|t| normalize_text(t))
            .unwrap_or_default();
        let words: Vec<&str> = raw_title
            .split(' ')
            .filter(|w| w.chars().count() > 1)
            .collect();
        let single_word_title = words.len() < 2;
        let coverage = if words.is_empty() {
            1.0
        } else {
            let matched = words.iter().filter(|w| song_title.contains(**w)).count();
            matched as f32 / words.len() as f32
        };

        if single_word_title || coverage <= 0.5 {
            score = score.min(3);
        }
    }

    score
}

/// Скачать страницу или API-ответ Genius системным curl.
///
/// Cloudflare у Genius помечает запросы reqwest как бота (`cf-mitigated:
/// challenge`, 403) — дело в отпечатке TLS/HTTP2, браузерные заголовки не
/// помогают: проверено h1/h2 и rustls/native-tls. Тот же адрес curl получает
/// с кодом 200, поэтому основной транспорт — curl, а reqwest остаётся
/// запасным, если curl в системе недоступен.
async fn fetch_genius_curl(url: &str, as_json: bool) -> Result<(u16, String), String> {
    let accept = if as_json {
        "application/json"
    } else {
        "text/html,application/xhtml+xml"
    };
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "soundwave-genius-{}-{stamp}.out",
        std::process::id()
    ));
    let path_arg = path.to_string_lossy().to_string();

    let mut curl = tokio::process::Command::new("curl.exe");
    #[cfg(windows)]
    {
        // 28.11.2026: без CREATE_NO_WINDOW curl.exe получал собственную консоль,
        // и при каждом запросе к Genius на экране мигало чёрное окно.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        curl.creation_flags(CREATE_NO_WINDOW);
    }
    let output = curl
        .arg("-sS")
        .arg("--compressed")
        .arg("--max-time")
        .arg("25")
        .arg("-A")
        .arg(BROWSER_UA)
        .arg("-H")
        .arg("Accept-Language: ru-RU,ru;q=0.9,en;q=0.8")
        .arg("-H")
        .arg(format!("Accept: {accept}"))
        .arg("-H")
        .arg("Referer: https://genius.com/")
        .arg("-o")
        .arg(&path_arg)
        .arg("-w")
        .arg("%{http_code}")
        .arg(url)
        .output()
        .await
        .map_err(|e| format!("curl недоступен: {e}"))?;

    let code = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u16>()
        .unwrap_or(0);
    let body = tokio::fs::read(&path)
        .await
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default();
    let _ = tokio::fs::remove_file(&path).await;

    if code == 0 {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("curl не ответил: {}", stderr.trim()));
    }

    Ok((code, body))
}

/// Один запрос к Genius: сначала curl, при его отсутствии — reqwest.
async fn fetch_genius_once(url: &str, as_json: bool) -> Result<(u16, String), String> {
    match fetch_genius_curl(url, as_json).await {
        Ok(pair) => Ok(pair),
        Err(curl_error) => {
            let request = HTTP
                .get(url)
                .header("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.8")
                .header("Referer", "https://genius.com/")
                .header(
                    "Accept",
                    if as_json {
                        "application/json"
                    } else {
                        "text/html,application/xhtml+xml"
                    },
                );

            match request.send().await {
                Ok(response) => {
                    let code = response.status().as_u16();
                    let body = response
                        .text()
                        .await
                        .map_err(|e| format!("не удалось прочитать ответ Genius: {e}"))?;
                    Ok((code, body))
                }
                Err(error) => Err(format!("{curl_error}; reqwest: {error}")),
            }
        }
    }
}

/// Запрос к Genius: JSON для поиска, HTML для страницы песни.
async fn fetch_genius(url: &str, as_json: bool) -> Result<String, String> {
    // Cloudflare у Genius отвечает 403 «на всякий случай» и снимает запрет
    // через секунду-две: тот же запрос сразу после отказа проходит. Повторы
    // экономят весь поиск — раньше первый 403 глушил Genius до конца запроса,
    // и текст находился только у LRCLIB (то есть почти никогда для перезаливов).
    let mut last_error = String::from("Genius не ответил");

    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400 * attempt)).await;
        }

        let (code, body) = match fetch_genius_once(url, as_json).await {
            Ok(pair) => pair,
            Err(error) => {
                last_error = error;
                continue;
            }
        };

        if code == 429 {
            // Genius начинает отвечать 429 после десятка запросов подряд; без
            // паузы остальные варианты названия жгут лимит впустую.
            cool_down_source_secs("genius", 300);
            return Err("Genius ограничил частоту запросов".to_string());
        }

        // 403 и 503 здесь — проверка Cloudflare, а не «страницы нет».
        if code == 403 || code == 503 {
            last_error = format!("Genius отклонил запрос ({code})");
            continue;
        }

        if !(200..300).contains(&code) {
            return Err(format!("Genius ответил {code}"));
        }

        return Ok(body);
    }

    // Три отказа подряд: короткая пауза источнику, чтобы следующие треки не
    // бились в ту же стену, и переход на запасной LRCLIB.
    cool_down_source_secs("genius", 45);
    Err(last_error)
}

/// Для однословного названия ник загрузчика не подтверждает артиста.
/// Допускаем проверку страницы по описанию только при полном совпадении
/// очищенного названия, не по отдельному слову или похожему имени.
fn genius_description_candidate(song: &Value, title: &str) -> bool {
    if genius_translation_page(song) {
        return false;
    }
    let song_title = song.get("title").and_then(Value::as_str).unwrap_or("");
    // Дополнительная проверка описанием предназначена для оригинала, а не
    // для другой языковой/ремикс-версии с парой общих строк припева.
    // Обычный поиск явно указанной версии остаётся на прежнем скоринге.
    if RE_PAREN.find_iter(song_title).any(|part| {
        RE_GENIUS_VERSION_HINT.is_match(part.as_str()) || is_tempo_modified(part.as_str())
    }) {
        return false;
    }
    let song_artist = song.get("primary_artist").and_then(|a| a.get("name"))
        .and_then(Value::as_str).unwrap_or("");
    if song_artist.to_lowercase().starts_with("genius ") {
        return false;
    }
    if artist_from_title(title).is_some_and(|a| !artist_names_match(song_artist, &a)) {
        return false;
    }
    let cleaned = clean_title(title);
    let cleaned = RE_BASS_TAIL.replace(&cleaned, "");
    let cleaned = RE_STYLE_TAIL.replace(&cleaned, "");
    let cleaned = normalize_text(&strip_tempo_marks_all(&cleaned));
    !cleaned.is_empty() && cleaned == normalize_text(song_title)
}

/// Строки, похожие на текст песни, из описания SoundCloud. Не включаем
/// URL, хэштеги и короткие рекламные фразы: они могут только породить
/// поисковых кандидатов, но не являются подтверждением результата.
fn lyric_search_phrases(description: &str) -> Vec<String> {
    let mut phrases = Vec::new();
    for line in description.lines().take(100) {
        let raw_line = line.trim();
        let line = normalize_text(raw_line);
        let words = line.split_whitespace().count();
        if words < 5 || line.chars().count() < 28 || line.contains("http")
            || line.split_whitespace().any(|word| word.starts_with('#'))
            || phrases.contains(&line)
        {
            continue;
        }
        phrases.push(line);
        if phrases.len() >= 3 {
            break;
        }
    }
    phrases
}

/// Дополнительные фразы из названия перезалива. Они нужны только как запросы
/// к lyric-индексу Genius: найденная страница всё равно обязана содержать эту
/// фразу в настоящем тексте песни.
fn title_lyric_search_phrases(title: &str) -> Vec<String> {
    let cleaned = clean_title(title);
    let song_part = RE_DASH_SPLIT
        .split(&cleaned)
        .last()
        .unwrap_or(&cleaned)
        .split(" x ")
        .next()
        .unwrap_or(&cleaned);
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current = Vec::new();

    for word in normalize_text(song_part).split_whitespace() {
        if matches!(word, "x" | "х" | "feat" | "ft" | "and" | "и" | "with") {
            if current.len() >= 2 {
                segments.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            continue;
        }
        if word.chars().count() >= 3 {
            current.push(word.to_string());
        }
    }
    if current.len() >= 2 {
        segments.push(current);
    }

    let mut result = Vec::new();
    for segment in segments {
        for size in (2..=segment.len().min(4)).rev() {
            for window in segment.windows(size) {
                let phrase = window.join(" ");
                if phrase.chars().count() >= 10 && !result.contains(&phrase) {
                    result.push(phrase);
                }
                if result.len() >= 3 {
                    return result;
                }
            }
        }
    }
    result
}

/// Две разные длинные строки из описания должны дословно присутствовать
/// в тексте песни. Одного названия, общей фразы или совпадения языка мало.
/// Нормализация убирает секции и бэк-вокал в скобках, но не заменяет слова.
fn description_confirms_lyrics(description: &str, lyrics: &str) -> bool {
    let lyrics = format!(" {} ", normalize_text(lyrics));
    let mut matched: Vec<String> = Vec::new();
    for line in lyric_search_phrases(description) {
        if lyrics.contains(&format!(" {line} ")) {
            matched.push(line);
            if matched.len() >= 2 {
                return true;
            }
        }
    }
    false
}

/// Подтверждение кандидата, найденного именно в разделе `lyric` Genius.
/// Поисковый фрагмент не принимаем за текст: проверяем, что запрошенная
/// многословная фраза действительно присутствует на загруженной странице.
fn search_lyrics_confirmed(song: &Value, lyrics: &str) -> bool {
    let Some(query) = song
        .get("__soundwave_lyric_query")
        .and_then(Value::as_str)
    else {
        return false;
    };
    let query = normalize_text(query);
    if query.split_whitespace().count() < 2 || query.chars().count() < 10 {
        return false;
    }
    format!(" {} ", normalize_text(lyrics)).contains(&format!(" {query} "))
}

/// Обычные и подтверждаемые описанием страницы имеют отдельные бюджеты.
fn genius_page_candidates(ranked: Vec<(i32, Value)>, titles: &[String], artists: &[String]) -> Vec<Value> {
    let mut regular_attempts = 0;
    let mut description_attempts = 0;
    ranked.into_iter().filter_map(|(rank, song)| {
        if rank < 5 { return None; }
        let needs_description = score_genius_song(&song, titles, artists) < 5;
        let (attempts, limit) = if needs_description {
            (&mut description_attempts, 5)
        } else {
            (&mut regular_attempts, 3)
        };
        if *attempts >= limit { return None; }
        *attempts += 1;
        Some(song)
    }).collect()
}

/// Ищет песню на Genius и достаёт из её страницы текст.
async fn find_genius_lyrics_with_loader(
    title: &str,
    artist: &str,
    description: &str,
    fallback: Option<&GeniusPageFallback>,
) -> PlainLyrics {
    // Genius на паузе после 429 — сразу отдаём ход LRCLIB.
    if source_is_cooling("genius") {
        return PlainLyrics::default();
    }

    let mut titles = title_variants(title);
    for candidate in title_candidates_from_description(description) {
        if !titles.contains(&candidate) {
            titles.push(candidate);
        }
    }
    let mut artists = artist_variants(artist);
    // Исполнители из названия тоже годятся как цель сравнения: в теге
    // перезалива стоит ник загрузчика, а настоящие имена — в названии.
    for name in artists_from_credits(title) {
        if !artists.iter().any(|v| v == &name) {
            artists.push(name);
        }
    }

    // «Superfresh Деньги падают с небес»: полного названия на Genius нет —
    // искать по нему и по русским словам значит сжечь десяток запросов
    // впустую. Само латинское название пробуем первым.
    let title_prefix = titles
        .first()
        .and_then(|title| latin_prefix_of_title(title));

    let mut queries: Vec<String> = Vec::new();
    let mut add_query = |value: String| {
        let trimmed = value.trim().to_string();
        if !trimmed.is_empty() && !queries.contains(&trimmed) {
            queries.push(trimmed);
        }
    };

    if let Some(prefix) = &title_prefix {
        for a in &artists {
            add_query(format!("{prefix} {a}"));
        }
        add_query(prefix.clone());
    }

    // Чередуем запросы с исполнителем и без него. Ник на SoundCloud часто не
    // совпадает с именем артиста на Genius («nsssive» вместо «Папин
    // Олимпос»), и запрос вместе с ним не находит вообще ничего. Раньше
    // первые четыре запроса были только с исполнителем — и поиск упирался
    // в пустоту.
    for t in &titles {
        for a in &artists {
            add_query(format!("{t} {a}"));
        }
        add_query(t.clone());
    }

    let mut seen: Vec<String> = Vec::new();
    let mut songs: Vec<Value> = Vec::new();

    for query in queries.iter().take(10) {
        let url = format!(
            "{GENIUS_ORIGIN}/api/search/multi?per_page=5&q={}",
            encode_uri_component(query)
        );

        let text = match fetch_genius(&url, true).await {
            Ok(text) => text,
            Err(_) => continue,
        };

        let search: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => continue,
        };

        let sections = search
            .get("response")
            .and_then(|r| r.get("sections"))
            .and_then(|s| s.as_array());

        if let Some(sections) = sections {
            for section in sections {
                let Some(hits) = section.get("hits").and_then(|h| h.as_array()) else {
                    continue;
                };
                for hit in hits {
                    let Some(song) = hit.get("result") else {
                        continue;
                    };
                    let url = song.get("url").and_then(|v| v.as_str());
                    let title = song.get("title").and_then(|v| v.as_str());
                    if !url.is_some_and(is_genius_url) || title.is_none() {
                        continue;
                    }

                    let key = song
                        .get("id")
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| url.unwrap_or_default().to_string());
                    if seen.contains(&key) {
                        continue;
                    }
                    seen.push(key);
                    songs.push(song.clone());
                }
            }
        }

        // Уверенное совпадение найдено — дальше не лезем.
        let best = songs
            .iter()
            .map(|song| score_genius_song(song, &titles, &artists))
            .max()
            .unwrap_or(-100);
        if best >= 13 {
            break;
        }

        // Страница названа ровно латинским названием из трека: точнее уже
        // не будет, остальные варианты — та же песня или чужая с этим словом.
        let prefix_found = title_prefix.as_deref().is_some_and(|prefix| {
            songs.iter().any(|song| {
                normalize_text(song.get("title").and_then(|v| v.as_str()).unwrap_or(""))
                    == prefix
            })
        });
        if prefix_found {
            break;
        }
    }

    // Второй проход: подходящего кандидата нет — пробуем одиночные слова
    // названия («beetles» из «ONDA ANDAR song of beetles #2016»). Основной
    // лимит запросов уходит на полные варианты, до отдельных слов очередь не
    // доходит. Результаты проходят тот же строгий скоринг.
    //
    // Раньше проход включался только при полностью пустом поиске. Поиск по
    // длинному названию («superfresh деньги падают с небес») возвращает
    // мусорные страницы: список не пуст, но порога не достигает ни одна, —
    // и отдельные слова не проверялись вовсе.
    let accepted_before = songs
        .iter()
        .map(|song| score_genius_song(song, &titles, &artists))
        .max()
        .unwrap_or(-100)
        >= 5;

    if !accepted_before {
        // Пары соседних слов. Перезаливы пишут составное название
        // («ШИПЫ/onda andar $chool Репак»), и Genius находит страницу по паре
        // соседних слов, а по целой строке с лишними пометками — нет. Раньше
        // пары строились только от первого слова («шипы …»), и, например,
        // «onda andar» из середины названия в них не попадало вовсе.
        let cleaned = clean_title(title);
        let tokens: Vec<&str> = cleaned
            .split(|c: char| c.is_whitespace() || c == '/')
            .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric() && c != '$'))
            .filter(|word| !word.is_empty())
            .collect();

        let mut extra: Vec<String> = Vec::new();
        for window in tokens.windows(2) {
            let (head, tail) = (window[0], window[1]);
            if head.chars().count() >= 2 && tail.chars().count() >= 3 {
                extra.push(format!("{head} {tail}"));
            }
        }

        extra.extend(
            queries
                .iter()
                .filter(|q| !q.contains(' ') && q.chars().count() >= 4)
                .take(8)
                .cloned(),
        );

        for query in extra.into_iter().take(10) {
            let url = format!(
                "{GENIUS_ORIGIN}/api/search/multi?per_page=5&q={}",
                encode_uri_component(&query)
            );

            let text = match fetch_genius(&url, true).await {
                Ok(text) => text,
                Err(_) => continue,
            };

            let search: Value = match serde_json::from_str(&text) {
                Ok(value) => value,
                Err(_) => continue,
            };

            if let Some(sections) = search.get("response").and_then(|r| r.get("sections")).and_then(|s| s.as_array()) {
                for section in sections {
                    let Some(hits) = section.get("hits").and_then(|h| h.as_array()) else {
                        continue;
                    };
                    for hit in hits {
                        let Some(song) = hit.get("result") else {
                            continue;
                        };
                        let url = song.get("url").and_then(|v| v.as_str());
                        let song_title = song.get("title").and_then(|v| v.as_str());
                        if !url.is_some_and(is_genius_url) || song_title.is_none() {
                            continue;
                        }

                        let key = song
                            .get("id")
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| url.unwrap_or_default().to_string());
                        if seen.contains(&key) {
                            continue;
                        }
                        seen.push(key);
                        songs.push(song.clone());
                    }
                }
            }

            let best = songs
                .iter()
                .map(|song| score_genius_song(song, &titles, &artists))
                .max()
                .unwrap_or(-100);
            if best >= 13 {
                break;
            }
        }
    }

    let description_has_lines = lyric_search_phrases(description).len() >= 2;
    // Дополнительный поиск по строкам из описания помогает перезаливам,
    // где название и ник не имеют отношения к оригиналу. Это только поиск
    // кандидатов: страницу пропустим лишь после совпадения двух строк текста.
    let mut lyric_queries = lyric_search_phrases(description);
    lyric_queries.extend(title_lyric_search_phrases(title));
    lyric_queries.dedup();
    if !lyric_queries.is_empty() {
        let mut extra_pages = Vec::new();
        for query in lyric_queries.iter().take(3) {
            let url = format!(
                "{GENIUS_ORIGIN}/api/search/multi?per_page=5&q={}",
                encode_uri_component(query)
            );
            let Ok(text) = fetch_genius(&url, true).await else { continue };
            let Ok(search) = serde_json::from_str::<Value>(&text) else { continue };
            let Some(sections) = search.get("response").and_then(|r| r.get("sections")).and_then(Value::as_array) else { continue };
            for section in sections {
                // Только результаты, найденные именно по тексту песни.
                if section.get("type").and_then(Value::as_str) != Some("lyric") {
                    continue;
                }
                let Some(hits) = section.get("hits").and_then(Value::as_array) else { continue };
                for hit in hits {
                    let Some(song) = hit.get("result") else { continue };
                    let Some(url) = song.get("url").and_then(Value::as_str) else { continue };
                    if !is_genius_url(url)
                        || song.get("primary_artist").and_then(|a| a.get("name")).and_then(Value::as_str).is_none()
                    {
                        continue;
                    }
                    // Переводы и явные версии (Remix/Cover/slowed) не
                    // принимаем за оригинал даже по совпадению строки.
                    if genius_translation_page(song) {
                        continue;
                    }
                    let cand_title = song.get("title").and_then(Value::as_str).unwrap_or("");
                    if RE_PAREN.find_iter(cand_title).any(|part| {
                        RE_GENIUS_VERSION_HINT.is_match(part.as_str())
                            || is_tempo_modified(part.as_str())
                    }) {
                        continue;
                    }
                    let key = song.get("id").map(Value::to_string).unwrap_or_default();
                    if key.is_empty() { continue; }
                    if seen.contains(&key) {
                        // Кандидат уже приходил из обычного поиска — не
                        // теряем доказательство: помечаем его lyric-запросом.
                        if let Some(existing) = songs.iter_mut().find(|s| {
                            s.get("id").map(Value::to_string).as_deref() == Some(key.as_str())
                        }) {
                            if existing.get("__soundwave_lyric_query").is_none() {
                                existing["__soundwave_lyric_query"] =
                                    Value::String(query.clone());
                            }
                        }
                        continue;
                    }
                    seen.push(key);
                    let mut candidate = song.clone();
                    candidate["__soundwave_lyric_query"] = Value::String(query.clone());
                    extra_pages.push(candidate);
                    if extra_pages.len() >= 5 { break; }
                }
                if extra_pages.len() >= 5 { break; }
            }
            if extra_pages.len() >= 5 { break; }
        }
        songs.extend(extra_pages);
    }

    let mut ranked: Vec<(i32, Value)> = songs
        .iter()
        .map(|song| {
            let score = score_genius_song(song, &titles, &artists);
            // Пять здесь — только место в очереди проверки HTML, не принятие
            // текста. Слабый кандидат обязан подтвердиться совпадением строк.
            let lyric_search_candidate = song.get("__soundwave_lyric_query").is_some();
            let rank = if lyric_search_candidate {
                5
            } else if score >= 0 && description_has_lines
                && genius_description_candidate(song, title)
            { score.max(5) } else { score };
            (rank, song.clone())
        })
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));

    // Слишком слабые совпадения пропускаем: лучше честное «не найдено»,
    // чем текст совсем другой песни.
    for song in genius_page_candidates(ranked, &titles, &artists) {
        let Some(url) = song.get("url").and_then(Value::as_str) else {
            continue;
        };
        if !is_genius_url(url) {
            continue;
        }
        let score = score_genius_song(&song, &titles, &artists);
        let candidate_title = song.get("title").and_then(Value::as_str).unwrap_or(title);

        let mut page = match fetch_genius(url, false).await {
            Ok(html) => {
                let lyrics = extract_genius_lyrics(&html);
                if lyrics.chars().count() >= 80 {
                    Some(PlainLyrics {
                        found: true,
                        title: Some(candidate_title.to_string()),
                        artist: song.get("primary_artist").and_then(|a| a.get("name"))
                            .and_then(Value::as_str).map(String::from).or_else(|| Some(artist.to_string())),
                        url: Some(url.to_string()),
                        lyrics: Some(lyrics),
                        error: None,
                        source: Some("genius".to_string()),
                        tempo_modified: None,
                    })
                } else { None }
            }
            Err(_) => None,
        };

        // WebView2 обходит Cloudflare, если основной HTTP-запрос не принёс
        // страницу с текстом. Адрес всё ещё берётся только из выдачи Genius.
        if page.is_none() {
            if let Some(loader) = fallback {
                page = loader(url.to_string(), candidate_title.to_string()).await;
            }
        }
        let Some(mut page) = page else { continue };
        // Резервный загрузчик мог вернуть found:false — это не кандидат,
        // иначе при score >= 5 поиск остановился бы на пустом результате.
        if !page.found {
            continue;
        }
        // WebView2 отдаёт только контейнеры текста без og:title — берём
        // название и исполнителя из выдачи Genius.
        if page.title.is_none() {
            page.title = Some(candidate_title.to_string());
        }
        if page.artist.is_none() {
            page.artist = song
                .get("primary_artist")
                .and_then(|a| a.get("name"))
                .and_then(Value::as_str)
                .map(String::from);
        }
        let lyrics = page.lyrics.as_deref().unwrap_or("");
        if score < 5
            && !description_confirms_lyrics(description, lyrics)
            && !search_lyrics_confirmed(&song, lyrics)
        {
            continue;
        }
        if score >= 5 || lyrics.chars().count() >= 80 {
            page.tempo_modified = if is_tempo_modified(title) { Some(true) } else { None };
            return page;
        }
    }

    PlainLyrics::default()
}

/// Текст песни по прямой ссылке на страницу Genius.
///
/// Нужен трекам-перезаливам, у которых в метаданных SoundCloud нет ни
/// исполнителя оригинала, ни описания: поиск Genius по названию такие
/// страницы не находит, связать их можно только вручную. Ссылку хранит
/// интерфейс (`lyricsLinks.ts`), Rust лишь скачивает и разбирает страницу.
/// Проверяет, что ссылка ведёт на страницу Genius по HTTPS.
///
/// Используется и для ручных ссылок, и для URL из выдачи поиска, и для
/// резервного WebView2: чужой адрес не должен открываться в скрытом окне.
pub fn is_genius_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url.trim()) else {
        return false;
    };
    matches!(parsed.host_str(), Some("genius.com") | Some("www.genius.com"))
        && parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.port().is_none()
}

pub async fn get_lyrics_from_url(url: &str, title: &str) -> PlainLyrics {
    let url = url.trim();
    if !is_genius_url(url) {
        return PlainLyrics {
            found: false,
            error: Some("поддерживаются только ссылки genius.com".to_string()),
            ..Default::default()
        };
    }

    // Текст со страницы не меняется, а Genius за частые запросы отвечает 403.
    // Кэш по адресу страницы экономит лимит: повторное открытие трека и
    // «Попробовать снова» не дёргают Genius заново.
    let key = format!("url|{url}");
    if let Some(cached) = cache_get(&PLAIN_CACHE, &key, GENIUS_CACHE_TTL) {
        let mut result: PlainLyrics = serde_json::from_value(cached).unwrap_or_default();
        if result.found && is_tempo_modified(title) {
            result.tempo_modified = Some(true);
        }
        if result.found {
            return result;
        }
    }

    let html = match fetch_genius(url, false).await {
        Ok(html) => html,
        Err(error) => {
            return PlainLyrics {
                found: false,
                error: Some(error),
                ..Default::default()
            }
        }
    };

    parse_genius_page(&html, url, title)
}

/// Разбирает уже загруженную страницу Genius.
///
/// Отдельно от загрузки: HTML приносит либо curl, либо встроенный браузер,
/// когда Cloudflare не пускает обычный HTTP-клиент.
pub fn parse_genius_page(html: &str, url: &str, title: &str) -> PlainLyrics {
    let key = format!("url|{url}");
    let lyrics = extract_genius_lyrics(html);
    if lyrics.chars().count() < 40 {
        return PlainLyrics {
            found: false,
            error: Some("на странице нет текста песни".to_string()),
            url: Some(url.to_string()),
            ..Default::default()
        };
    }

    let (page_title, page_artist) = genius_page_meta(&html);
    let result = PlainLyrics {
        found: true,
        title: page_title,
        artist: page_artist,
        url: Some(url.to_string()),
        lyrics: Some(lyrics),
        error: None,
        source: Some("genius".to_string()),
        // Привязка к странице не отменяет пометку о смене темпа: на slowed-
        // версии караоке по таймингам оригинала всё равно разъедется.
        tempo_modified: if is_tempo_modified(title) {
            Some(true)
        } else {
            None
        },
    };

    if let Ok(value) = serde_json::to_value(&result) {
        cache_set(&PLAIN_CACHE, key, value, GENIUS_CACHE_LIMIT);
    }

    result
}

/// Название и исполнитель со страницы Genius (`<meta property="og:title">`).
///
/// Значения нужны только для показа и поиска таймингов в LRCLIB, поэтому
/// разбор простой: Genius пишет `Исполнитель – Название Lyrics`.
fn genius_page_meta(html: &str) -> (Option<String>, Option<String>) {
    let marker = "property=\"og:title\"";
    let Some(at) = html.find(marker) else {
        return (None, None);
    };
    let tail = &html[at..];
    let Some(content_at) = tail.find("content=\"") else {
        return (None, None);
    };
    let rest = &tail[content_at + "content=\"".len()..];
    let Some(end) = rest.find('"') else {
        return (None, None);
    };
    let raw = decode_html_entities(rest[..end].trim());

    let cleaned = raw
        .strip_suffix(" Lyrics")
        .or_else(|| raw.strip_suffix(" lyrics"))
        .unwrap_or(&raw)
        .trim()
        .to_string();

    let split = cleaned
        .split_once(" – ")
        .or_else(|| cleaned.split_once(" — "))
        .or_else(|| cleaned.split_once(" - "));
    match split {
        Some((artist, title)) if !artist.trim().is_empty() && !title.trim().is_empty() => (
            Some(title.trim().to_string()),
            Some(artist.trim().to_string()),
        ),
        _ => (Some(cleaned), None),
    }
}

/// Кэш: тексты не меняются, а Genius не любит частые запросы.
fn cache_get(cache: &Cache, key: &str, ttl: Duration) -> Option<Value> {
    let guard = cache.lock().ok()?;
    let (value, at) = guard.get(key)?;
    if at.elapsed() < ttl {
        return Some(value.clone());
    }
    None
}

fn cache_set(cache: &Cache, key: String, value: Value, limit: usize) {
    let Ok(mut guard) = cache.lock() else {
        return;
    };

    guard.insert(key.clone(), (value, Instant::now()));

    // Удаляем самые старые записи, пока кэш не уляжется в лимит.
    while guard.len() > limit {
        let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, (_, at))| *at)
            .map(|(key, _)| key.clone())
        else {
            break;
        };
        guard.remove(&oldest);
    }
}

/// Текст песни: сначала Genius, при неудаче — LRCLIB.
pub async fn get_lyrics(title: &str, artist: &str, description: &str, duration_ms: f64) -> PlainLyrics {
    get_lyrics_with_fallback(title, artist, description, duration_ms, None).await
}

/// Версия поиска, допускающая скрытое окно WebView2 для обхода Cloudflare.
pub async fn get_lyrics_with_fallback(
    title: &str,
    artist: &str,
    description: &str,
    duration_ms: f64,
    fallback: Option<GeniusPageFallback>,
) -> PlainLyrics {
    let key = format!(
        "{}|{}|{}",
        title.to_lowercase(),
        artist.to_lowercase(),
        (duration_ms / 1000.0).round() as i64
    );

    if let Some(cached) = cache_get(&PLAIN_CACHE, &key, GENIUS_CACHE_TTL) {
        let cached: PlainLyrics = serde_json::from_value(cached).unwrap_or_default();
        // Промах помним меньше: правила поиска улучшаются, и «текст не
        // найден», застрявший на весь срок жизни кэша, после обновления —
        // заведомо неверный ответ. Найденный текст не устаревает.
        if cached.found || cache_get(&PLAIN_CACHE, &key, MISS_CACHE_TTL).is_some() {
            return cached;
        }
    }

    let mut result = match find_genius_lyrics_with_loader(
        title,
        artist,
        description,
        fallback.as_ref(),
    ).await {
        result if result.found => result,
        _ => get_lrclib_plain_lyrics(title, artist, duration_ms).await,
    };

    // Караоке для speed up / slowed версий бессмысленно: тайминги оригинала
    // разъедутся со звуком. Говорим интерфейсу, но текст всё равно отдаём.
    if is_tempo_modified(title) {
        result.tempo_modified = Some(true);
    }

    // Пустой ответ из-за недоступного Genius не запоминаем: через минуту
    // Cloudflare пропустит, и тот же трек найдётся без кнопки «Попробовать
    // снова». Иначе отказ источника висел бы в кэше десять минут.
    if !result.found && source_is_cooling("genius") {
        return result;
    }

    if let Ok(value) = serde_json::to_value(&result) {
        cache_set(&PLAIN_CACHE, key, value, GENIUS_CACHE_LIMIT);
    }

    result
}

/// Есть ли в теле LRC хотя бы одна метка времени строки.
///
/// Lrcmux умеет отдавать текст без таймингов: у песни просто нет разметки.
/// Такой ответ нельзя считать синхронизацией — разбор даёт ноль строк, и
/// караоке остаётся пустым, хотя текст найден.
fn has_lrc_timestamps(body: &str) -> bool {
    body.lines().any(|line| {
        let Some(rest) = line.trim_start().strip_prefix('[') else {
            return false;
        };
        let Some(end) = rest.find(']') else {
            return false;
        };
        let inside = &rest[..end];
        inside.contains(':')
            && inside
                .chars()
                .all(|c| c.is_ascii_digit() || c == ':' || c == '.')
    })
}

/// Снимает с LRC метки времени строк и слов — остаётся чистый текст.
fn strip_lrc_timestamps(body: &str) -> String {
    let mut out: Vec<String> = Vec::new();

    for line in body.lines() {
        let mut rest = line.trim_start();
        while rest.starts_with('[') {
            let Some(end) = rest.find(']') else { break };
            rest = rest[end + 1..].trim_start();
        }

        // Метки слов в Enhanced LRC выглядят как «<00:12.34>».
        let mut cleaned = String::with_capacity(rest.len());
        let mut in_tag = false;
        for ch in rest.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => in_tag = false,
                _ if !in_tag => cleaned.push(ch),
                _ => {}
            }
        }

        let cleaned = cleaned.trim();
        if !cleaned.is_empty() {
            out.push(cleaned.to_string());
        }
    }

    out.join("\n")
}

/// Запасной источник текста — LRCLIB.
async fn get_lrclib_plain_lyrics(title: &str, artist: &str, duration_ms: f64) -> PlainLyrics {
    let cache_key = format!(
        "plain|{}|{}|{}",
        title.to_lowercase(),
        artist.to_lowercase(),
        (duration_ms / 1000.0).round() as i64
    );

    if let Some(cached) = cache_get(&PLAIN_CACHE, &cache_key, GENIUS_CACHE_TTL) {
        return serde_json::from_value(cached).unwrap_or_default();
    }

    // Сначала прямой адрес записи: артист и название известны, длительность
    // известна — точнее этого запроса не бывает. Оценка всё равно применяется.
    // Если запись подошла, она и будет лучшей: точнее её уже не найти.
    let mut direct: Option<(f32, Value)> = None;
    if !artist.is_empty() && duration_ms > 0.0 {
        let exact_title = clean_title(title);
        if let Some(entry) = lrclib_exact_entry(title, artist, duration_ms, "").await {
            if entry
                .get("plainLyrics")
                .and_then(|v| v.as_str())
                .map(|plain| plain.trim().chars().count() >= 40)
                .unwrap_or(false)
                && version_markers_compatible(title, entry.get("trackName").and_then(|v| v.as_str()).unwrap_or(""))
            {
                let score = score_lrc_track(&entry, &exact_title, artist, duration_ms);
                if score >= 4.0 {
                    direct = Some((score, entry));
                }
            }
        }
    }

    let mut titles = vec![title.to_string()];
    for variant in title_variants(title) {
        if !titles.contains(&variant) {
            titles.push(variant);
        }
    }
    // Вариантов бывает много (слэш, отдельные слова) — по одному запросу на
    // каждый LRCLIB не любит, поэтому ограничиваемся самыми полезными.
    titles.truncate(6);

    let mut artists = vec![artist.to_string()];
    for variant in artist_variants(artist).into_iter().take(1) {
        if !artists.contains(&variant) {
            artists.push(variant);
        }
    }
    // Пустой артист — это поиск только по названию; так тоже ищем.
    artists.push(String::new());
    artists.truncate(3);

    // Прямая запись — заведомо лучшая; поиск по вариантам только если она
    // не подошла, иначе он затирал бы точный результат случайным совпадением.
    let mut best: Option<(f32, Value)> = direct;

    'outer: for t in &titles {
        for a in &artists {
            // Источник на паузе после 429 — не тратим на него запросы.
            if source_is_cooling("lrclib") {
                break 'outer;
            }
            let url = if a.is_empty() {
                format!("{LRCLIB_API}?track_name={}", encode_uri_component(t))
            } else {
                format!(
                    "{LRCLIB_API}?track_name={}&artist_name={}",
                    encode_uri_component(t),
                    encode_uri_component(a)
                )
            };

            let Ok(response) = HTTP
                .get(&url)
                .header("User-Agent", LRCLIB_UA)
                .header("Accept", "application/json")
                .timeout(LRCLIB_TIMEOUT)
                .send()
                .await
            else {
                continue;
            };

            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("lrclib", response.headers());
                break 'outer;
            }

            if !response.status().is_success() {
                continue;
            }

            let Ok(list) = response.json::<Value>().await else {
                continue;
            };

            let Some(items) = list.as_array() else {
                continue;
            };

            for entry in items {
                let Some(plain) = entry.get("plainLyrics").and_then(|v| v.as_str()) else {
                    continue;
                };
                if plain.trim().chars().count() < 40 {
                    continue;
                }

                // Название должно хоть как-то совпасть: иначе при поиске по
                // одному слову («RANE») в выборку попадают десятки чужих
                // песен, и побеждает случайная с подходящей длительностью.
                if !lrc_title_matches(entry, title) {
                    continue;
                }

                // Оценка идёт по исходному названию, а не по варианту запроса:
                // иначе «RANE» из «RANE/ШИПЫ» засчиталось бы как точное
                // совпадение с чужой песней «Rane» другого исполнителя.
                let score = score_lrc_track(entry, title, artist, duration_ms);
                if is_better_lrc(score, entry, &best, duration_ms) {
                    best = Some((score, entry.clone()));
                }
            }

            // Точная запись из `/api/get` уже есть — общий поиск по вариантам
            // названия ничего лучше не даст.
            if best.as_ref().map(|(s, _)| *s >= 18.0).unwrap_or(false) {
                break 'outer;
            }
        }
    }

    // Второй проход — варианты написания с двоякими транслитерациями
    // («kashalot» → «cachalot»). До него доходит дело, только когда
    // обычный поиск не нашёл ничего; записи всё равно проходят строгие
    // фильтры отбора, так что чужой текст это не пропустит.
    if best.is_none() {
        let variants = spelling_variants(title);
        if !variants.is_empty() {
            let spell_artists = [artist.to_string(), String::new()];
            'spell: for variant in &variants {
                for a in &spell_artists {
                    if source_is_cooling("lrclib") {
                        break 'spell;
                    }
                    let url = if a.is_empty() {
                        format!("{LRCLIB_API}?track_name={}", encode_uri_component(variant))
                    } else {
                        format!(
                            "{LRCLIB_API}?track_name={}&artist_name={}",
                            encode_uri_component(variant),
                            encode_uri_component(a)
                        )
                    };

                    let Ok(response) = HTTP
                        .get(&url)
                        .header("User-Agent", LRCLIB_UA)
                        .header("Accept", "application/json")
                        .timeout(LRCLIB_TIMEOUT)
                        .send()
                        .await
                    else {
                        continue;
                    };
                    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                        cool_down_source("lrclib", response.headers());
                        break 'spell;
                    }
                    if !response.status().is_success() {
                        continue;
                    }
                    let Ok(list) = response.json::<Value>().await else {
                        continue;
                    };
                    let Some(items) = list.as_array() else {
                        continue;
                    };

                    for entry in items {
                        let Some(plain) = entry.get("plainLyrics").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if plain.trim().chars().count() < 40 {
                            continue;
                        }

                        // Шлюз — по варианту запроса: он и привёл к записи.
                        if !lrc_title_matches(entry, variant) {
                            continue;
                        }

                        // Оценка по обоим названиям: варианту и исходному.
                        let score = score_lrc_track(entry, title, artist, duration_ms)
                            .max(score_lrc_track(entry, variant, artist, duration_ms));
                        if is_better_lrc(score, entry, &best, duration_ms) {
                            best = Some((score, entry.clone()));
                        }
                    }

                    if best.as_ref().map(|(s, _)| *s >= 18.0).unwrap_or(false) {
                        break 'spell;
                    }
                }
            }
        }
    }

    // Fallback: Karalyr — LRCLIB-совместимый, отдаёт plain-текст тоже.
    if best.is_none() && !source_is_cooling("karalyr") {
        let url = format!(
            "{}?track_name={}&artist_name={}&duration={}",
            KARALYR_API,
            encode_uri_component(title),
            encode_uri_component(artist),
            (duration_ms / 1000.0).round() as i64
        );
        if let Ok(response) = HTTP
            .get(&url)
            .header("User-Agent", LRCLIB_UA)
            .header("Accept", "application/json")
            .timeout(KARALYR_TIMEOUT)
            .send()
            .await
        {
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("karalyr", response.headers());
            }
            if response.status().is_success() {
                if let Ok(entry) = response.json::<Value>().await {
                    if let Some(plain) = entry.get("plainLyrics").and_then(|v| v.as_str()) {
                        if plain.trim().chars().count() > 20 {
                            let track_name = entry
                                .get("trackName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if lrc_title_matches(&entry, title)
                                && version_markers_compatible(title, track_name)
                                && lrc_artist_matches(&entry, title, artist)
                            {
                                best = Some((8.0, entry));
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback: Lrcmux — тот же агрегатор, что даёт караоке. Умеет отдавать и
    // обычный текст, когда на LRCLIB записи нет вовсе. Ищем по паре «артист +
    // название»: Lrcmux находит перезаливы, где в теге стоит ник загрузившего
    // («lightprey»), а на странице указан настоящий исполнитель.
    if best.is_none() && !source_is_cooling("lrcmux") {
        let url = format!(
            "https://api.lrcmux.dev/get?artist={}&title={}&format=lrc",
            encode_uri_component(artist),
            encode_uri_component(title)
        );
        if let Ok(response) = HTTP
            .get(&url)
            .header("User-Agent", LRCLIB_UA)
            .timeout(KARALYR_TIMEOUT)
            .send()
            .await
        {
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("lrcmux", response.headers());
            }
            if response.status().is_success() {
                if let Ok(body) = response.text().await {
                    let plain = strip_lrc_timestamps(&body);
                    if plain.trim().chars().count() >= 80 {
                        let entry = serde_json::json!({
                            "plainLyrics": plain,
                            "trackName": title,
                            "artistName": artist,
                            "duration": (duration_ms / 1000.0)
                        });
                        best = Some((8.0, entry));
                    }
                }
            }
        }
    }

    let result = match best {
        Some((score, entry)) if score >= 4.0 => PlainLyrics {
            found: true,
            title: entry
                .get("trackName")
                .and_then(|v| v.as_str())
                .map(String::from),
            artist: entry
                .get("artistName")
                .and_then(|v| v.as_str())
                .map(String::from),
            url: entry
                .get("url")
                .and_then(|v| v.as_str())
                .map(|path| format!("https://lrclib.net{path}")),
            lyrics: entry
                .get("plainLyrics")
                .and_then(|v| v.as_str())
                .map(String::from),
            error: None,
            source: Some("lrclib".to_string()),
            tempo_modified: None,
        },
        _ => PlainLyrics::default(),
    };

    if let Ok(value) = serde_json::to_value(&result) {
        cache_set(&PLAIN_CACHE, cache_key, value, GENIUS_CACHE_LIMIT);
    }

    result
}

/// Точный запрос LRCLIB по тройке «артист + название + длительность».
///
/// Поиск `/api/search` отдаёт сотни похожих песен, и строгие фильтры иногда
/// режут верную запись заодно с чужими. `/api/get` адресует ровно одну
/// запись: если она существует, это почти наверняка та же песня. Но ответ
/// всё равно прогоняется через прежнюю оценку — мало ли что там лежит.
async fn lrclib_exact_entry(
    title: &str,
    artist: &str,
    duration_ms: f64,
    album: &str,
) -> Option<Value> {
    if source_is_cooling("lrclib") {
        return None;
    }

    let request = HTTP
        .get(format!("{LRCLIB_API_BASE}/get"))
        .query(&[
            ("artist_name", artist),
            ("track_name", clean_title(title).as_str()),
            ("album_name", album),
            ("duration", &(duration_ms / 1000.0).round().to_string()),
        ])
        .header("User-Agent", LRCLIB_UA)
        .header("Accept", "application/json")
        .timeout(LRCLIB_TIMEOUT)
        .send()
        .await
        .ok()?;

    if request.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        cool_down_source("lrclib", request.headers());
        return None;
    }

    if !request.status().is_success() {
        return None;
    }

    request.json::<Value>().await.ok()
}
/// version, live, bootleg, acoustic, instrumental, radio, extended, slowed,
/// sped, reverb, nightcore, bass boosted, cover, acapella и т.п.
/// Используется, чтобы не подхватить тайминги оригинала для ремикса:
/// если в названии трека есть такой маркер, а у записи LRCLIB его нет —
/// это разные версии с разными словами.
fn version_markers(title: &str) -> Vec<String> {
    const MARKERS: &[&str] = &[
        "remix", "mix", "edit", "version", "live", "bootleg", "acoustic",
        "instrumental", "radio", "extended", "slowed", "sped", "reverb",
        "nightcore", "boosted", "cover", "acapella", "mashup", "flip",
    ];
    let lowered = title.to_lowercase();
    let mut found: Vec<String> = Vec::new();
    for marker in MARKERS {
        if lowered.contains(marker) {
            found.push((*marker).to_string());
        }
    }
    found
}

/// Совместимы ли маркеры версии: если в названии трека есть маркер, он
/// должен быть и в названии записи LRCLIB.
fn version_markers_compatible(want_title: &str, track_title: &str) -> bool {
    let want_markers = version_markers(want_title);
    if want_markers.is_empty() {
        return true;
    }
    let track_markers = version_markers(track_title);
    want_markers.iter().all(|m| track_markers.contains(m))
}

/// Варианты написания с двоякими транслитерациями.
///
/// «Кашалот» перезаливы пишут kashalot, а сама группа — cachalot:
/// русская К даёт k или c, ш — sh или ch. Правило чисто механическое,
/// варианты идут только в поисковые запросы — отбор записей остаётся
/// строгим (совпадение артиста, длительность, пороги оценки).
fn spelling_variants(title: &str) -> Vec<String> {
    let normalized = normalize_text(title);
    let mut out: Vec<String> = Vec::new();

    for word in normalized.split(' ') {
        if word.chars().count() < 4 {
            continue;
        }

        let mut candidates: Vec<String> = Vec::new();

        // «кашалот» и «kashalot» — одно слово в разных алфавитах: кириллицу
        // сначала транслитерируем, иначе замены sh/k до неё не доберутся
        // («кашалот» → «kashalot» → «cachalot»). Сам транслит тоже вариант:
        // запись может лежать под транслитерированным названием.
        let translit = translit_ru(word);
        if translit != word {
            candidates.push(translit.clone());
        }

        for base in [word, translit.as_str()] {
            // ш → ch: «kashalot» → «kachalot»
            if base.contains("sh") {
                candidates.push(base.replace("sh", "ch"));
            }

            // К → c: латинские заимствования часто пишут через c.
            if let Some(rest) = base.strip_prefix('k') {
                if rest.chars().count() >= 3 {
                    candidates.push(format!("c{rest}"));
                }
            }

            // Обе замены разом: «kashalot» → «kachalot» → «cachalot».
            if base.contains("sh") {
                let stepped = base.replace("sh", "ch");
                if let Some(rest) = stepped.strip_prefix('k') {
                    if rest.chars().count() >= 3 {
                        candidates.push(format!("c{rest}"));
                    }
                }
            }
        }

        for variant in candidates {
            if variant != word && !out.contains(&variant) {
                out.push(variant);
            }
        }
    }

    out
}

/// Вариант названия в украинской орфографии.
///
/// LRCLIB хранит русские песни и в украинском написании («Гімн України»),
/// а поиск там буквальный: по русской орфографии такие записи не находятся
/// вовсе. Правила соответствия дают один вариант: «ы» → «и», «и» после
/// гласной → «ї» («Украины» → «України»), иначе «и» → «і»
/// («гимн» → «Гімн»). Неточный вариант просто не найдёт записей.
fn ukrainian_variant(title: &str) -> Option<String> {
    const VOWELS: [char; 10] = ['а', 'е', 'ё', 'и', 'о', 'у', 'ы', 'э', 'ю', 'я'];

    let mut changed = false;
    let mut out = String::with_capacity(title.len());
    let mut prev_was_vowel = false;

    for ch in title.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        let mapped = match lower {
            'ы' => Some('и'),
            'и' if prev_was_vowel => Some('ї'),
            'и' => Some('і'),
            _ => None,
        };
        prev_was_vowel = VOWELS.contains(&lower);
        match mapped {
            Some(replacement) => {
                changed = true;
                // Сохраняем регистр: «Гимн УКРАИНЫ» → «Гімн УКРАЇНИ».
                if ch.is_uppercase() {
                    out.extend(replacement.to_uppercase());
                } else {
                    out.push(replacement);
                }
            }
            None => out.push(ch),
        }
    }

    if changed { Some(out) } else { None }
}

/// Совпадает ли название записи LRCLIB с искомым.
///
/// Отдельно от оценки: одной только близкой длительности и знакомого
/// исполнителя мало — иначе для «Официантка - Папин Олимпос» побеждала бы
/// любая другая песня того же артиста, лишь бы совпала по времени.
fn lrc_title_matches(entry: &Value, title: &str) -> bool {
    let want = normalize_for_match(title);
    let track = normalize_for_match(entry.get("trackName").and_then(|v| v.as_str()).unwrap_or(""));

    if want.is_empty() || track.is_empty() {
        return false;
    }

    // «4.30 (hardstyle remix)» и «Четыре тридцать» — одна песня.
    if numeral_equivalent(title, entry.get("trackName").and_then(|v| v.as_str()).unwrap_or("")) {
        return true;
    }

    if track == want || track.contains(&want) || want.contains(&track) {
        return true;
    }

    // Хотя бы одно слово названия должно найтись в названии записи:
    // «RANE» из «RANE/ШИПЫ ONDA ANDAR #2016» подходит, «СХИ» — нет.
    want.split(' ')
        .filter(|w| w.chars().count() > 2)
        .any(|w| track.contains(w))
}

/// Артист записи LRCLIB совпадает с артистом трека или назван в названии.
///
/// Название в названии — обычный случай перезалива: в теге артиста стоит ник
/// загрузившего («nsssive»), а настоящий исполнитель указан в самом названии.
/// Пустой артист трека ничего не говорит — тогда не мешаем выбирать по
/// названию и длительности.
fn lrc_artist_matches(entry: &Value, title: &str, artist: &str) -> bool {
    let want_title = normalize_for_match(title);
    let want_artist = normalize_for_match(artist);
    let raw_track_artist = entry
        .get("artistName")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let track_artist = normalize_for_match(raw_track_artist);

    if want_artist.is_empty() {
        return true;
    }

    if track_artist.is_empty() {
        return false;
    }

    if track_artist.chars().count() >= 4 && want_title.contains(&track_artist) {
        return true;
    }

    // Артист написан в названии слитно: «cachalot ondaandar» — это
    // «Кашалот» + ONDA ANDAR, пробелы при склейке потерялись. Сравниваем
    // без пробелов с обеих сторон.
    let want_title_joined = want_title.replace(' ', "");
    let track_artist_joined = track_artist.replace(' ', "");
    if track_artist_joined.chars().count() >= 4
        && want_title_joined.contains(&track_artist_joined)
    {
        return true;
    }

    artist_names_match(artist, raw_track_artist)
}

/// Доля слов искомого названия, которые есть в названии записи LRCLIB.
///
/// «Truth» от Jaxomy покрывает лишь одно слово из «truth yandere^^ (ultra
/// slowed)» — это другая песня, даже если длительности случайно совпали.
fn lrc_title_coverage(entry: &Value, title: &str) -> f32 {
    let want = normalize_for_match(title);
    let track = normalize_for_match(
        entry
            .get("trackName")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    );

    let words: Vec<&str> = want
        .split(' ')
        .filter(|w| w.chars().count() > 1)
        .collect();
    if words.is_empty() {
        return 0.0;
    }

    let matched = words.iter().filter(|w| track.contains(**w)).count();
    matched as f32 / words.len() as f32
}

/// Стоит ли заменить текущего кандидата LRCLIB этим.
///
/// При равной оценке выбираем запись, ближайшую по длительности: на одну
/// песню на LRCLIB бывают и оригинал, и ускоренная версия, и по названию с
/// артистом они неотличимы — но ближайшая по времени точнее по структуре.
fn is_better_lrc(
    score: f32,
    entry: &Value,
    best: &Option<(f32, Value)>,
    duration_ms: f64,
) -> bool {
    match best {
        None => true,
        Some((best_score, best_entry)) => {
            score > *best_score
                || (score == *best_score
                    && lrc_duration_diff(entry, duration_ms)
                        < lrc_duration_diff(best_entry, duration_ms))
        }
    }
}

/// Разница длительности записи LRCLIB и трека в миллисекундах.
fn lrc_duration_diff(entry: &Value, duration_ms: f64) -> f64 {
    entry
        .get("duration")
        .and_then(|v| v.as_f64())
        .map(|duration| (duration * 1000.0 - duration_ms).abs())
        .unwrap_or(f64::INFINITY)
}

/// Насколько запись LRCLIB похожа на нужный трек.
fn score_lrc_track(entry: &Value, title: &str, artist: &str, duration_ms: f64) -> f32 {
    let want_title = normalize_for_match(title);
    let want_artist = normalize_for_match(artist);
    let track_title = normalize_for_match(entry.get("trackName").and_then(|v| v.as_str()).unwrap_or(""));
    let raw_track_artist = entry.get("artistName").and_then(|v| v.as_str()).unwrap_or("");
    let track_artist = normalize_for_match(raw_track_artist);

    if track_title.is_empty() {
        return -100.0;
    }

    let mut score = 0.0f32;

    // Число словами («4.30» и «Четыре тридцать») — то же название: это
    // сильнее любой частичной похожести.
    let numeral_eq = numeral_equivalent(title, entry.get("trackName").and_then(|v| v.as_str()).unwrap_or(""));

    if numeral_eq || track_title == want_title {
        score += 10.0;
    } else if track_title.contains(&want_title) || want_title.contains(&track_title) {
        score += 6.0;
    } else {
        let words: Vec<&str> = want_title.split(' ').filter(|w| w.chars().count() > 1).collect();
        if !words.is_empty() {
            let matched = words.iter().filter(|w| track_title.contains(*w)).count();
            score += (matched as f32 / words.len() as f32) * 3.0;
        }
    }

    // Артист записи назван в нашем названии трека — сильный признак, что это
    // та же песня. Нужен и когда артист трека известен: у перезаливов в теге
    // стоит ник загрузившего («nsssive»), а не настоящий исполнитель, и без
    // этой проверки побеждает чужая песня того же исполнителя с похожей
    // длительностью. Слитное написание тоже считаем: «cachalot ondaandar»
    // — это «Кашалот» + ONDA ANDAR без пробела.
    let want_title_joined = want_title.replace(' ', "");
    let track_artist_joined = track_artist.replace(' ', "");
    let artist_in_title = track_artist.chars().count() >= 4
        && (want_title.contains(&track_artist)
            || (track_artist_joined.chars().count() >= 4
                && want_title_joined.contains(&track_artist_joined)));
    if artist_in_title {
        score += 8.0;
    }

    if !want_artist.is_empty() && !track_artist.is_empty() {
        if track_artist == want_artist {
            score += 8.0;
        } else if artist_names_match(artist, raw_track_artist) {
            // Коллаборация: у записи «k0vertessence; B4YLUm», у трека
            // «k0vertessence». Исполнитель тот же, просто тег полнее.
            score += 4.0;
        }
    } else if want_artist.is_empty() && artist_in_title {
        // Артиста в теге трека нет (или там заглушка «*»), зато он назван в
        // самом названии: «RANE/ШИПЫ ONDA ANDAR #2016» на LRCLIB лежит как
        // «RANE — ONDA ANDAR». Совпадение артиста внутри названия — сильный
        // признак, иначе побеждает чужая песня «Rane» той же длительности.
        score += 8.0;
    }

    // Длительность помогает выбрать нужную версию среди ремиксов.
    if duration_ms > 0.0 {
        if let Some(duration) = entry.get("duration").and_then(|v| v.as_f64()) {
            let diff = (duration * 1000.0 - duration_ms).abs();
            if diff <= 3000.0 {
                score += 4.0;
            } else if diff <= 10_000.0 {
                score += 2.0;
            } else if diff > 45_000.0 {
                score -= 3.0;
            }
        }
    }

    // Чужой артист — доверять одному названию нельзя.
    //  * Название покрывает половину слов трека или меньше («Truth» внутри
    //    «truth yandere» после отбрасывания «(ultra slowed)») — это другая
    //    песня, даже если длительности совпали.
    //  * Однословное название вроде «Рассвет» или «temptation» слишком общее:
    //    без совпадения артиста это другая песня, даже при точной
    //    длительности. «gorgon — temptation» и «Gorgon City — Sweet
    //    Temptation» — разные треки, хотя слова входят друг в друга.
    //  * Многословное и уникальное название («ВЫЗВАЛ ШЛЮХУ x mylancore»)
    //    пропускаем: перезаливы и ремиксы часто отличаются по длительности.
    let single_word_title = want_title.split(' ').filter(|w| !w.is_empty()).count() < 2;
    // Число словами — это то же название, чужой артист записи его не
    // перекрывает: ремикс перезаливает другой ник, а исполнитель настоящий.
    let coverage = lrc_title_coverage(entry, title);

    if !numeral_eq && !lrc_artist_matches(entry, title, artist) {
        let weak_title = coverage <= 0.5;

        if weak_title || single_word_title {
            score = score.min(3.0);
        }
    }

    // Совпадение артиста само по себе не спасает от чужой песни, когда
    // название записи покрывает лишь малую часть названия трека. Перезаливы
    // живут под ником загрузившего, и на LRCLIB тот же ник ведёт другие
    // записи: «ШИПЫ Vandal+» от «essencé» (77 с) — другая песня, хотя ник
    // совпал и длительность близка; в нашем названии «шипы» — исполнитель
    // («ШИПЫ/onda andar $chool»), а не песня. Совпадение ника давало 8 очков
    // и пропускало такую запись через порог 6.0.
    //
    // Не трогаем случаи, где запись — часть нашего названия (её слова целиком
    // входят в трек: «Song» для «Song (prod. X)») и где артист записи назван
    // в самом названии трека («RANE/ШИПЫ ONDA ANDAR»): там короткое название
    // записи как раз и есть название песни.
    let title_inside = track_title.contains(&want_title) || want_title.contains(&track_title);
    if !numeral_eq && !artist_in_title && !title_inside && coverage < 0.34 {
        score = score.min(3.0);
    }

    score
}

/// Тайминги строк для караоке — из открытого каталога LRCLIB.
pub async fn get_synced_lyrics(title: &str, artist: &str, duration_ms: f64) -> SyncedLyrics {
    if is_tempo_modified(title) {
        return SyncedLyrics::default();
    }

    // Бюджет поиска — как в NeDotify (`LyricsLookup.BUDGET`): вся цепочка
    // запросов обязана уложиться в 8 секунд и 51 запрос, иначе панель
    // караоке слишком долго висит в «загрузке».
    let deadline = Instant::now() + SYNCED_BUDGET;
    let mut requests: usize = 0;
    let mut best: Option<(f32, Value)> = None;
    let mut best_source: Option<&'static str> = None;

    let cache_key = format!(
        "{}|{}|{}",
        title.to_lowercase(),
        artist.to_lowercase(),
        (duration_ms / 1000.0).round() as i64
    );

    if let Some(cached) = cache_get(&SYNC_CACHE, &cache_key, SYNC_CACHE_TTL) {
        return serde_json::from_value(cached).unwrap_or_default();
    }
    // Промах живёт сутки (как `LyricsLookup._ttl`): позже тайминги могут
    // появиться в LRCLIB или rich-источниках — тогда их увидят сразу.
    if let Some(cached) = cache_get(&SYNC_CACHE, &format!("miss|{cache_key}"), SYNC_MISS_TTL) {
        return serde_json::from_value(cached).unwrap_or_default();
    }

    // Точная запись по «артист + название + длительность»: для караоке это
    // самый надёжный путь, ведь тайминги должны совпасть со звуком.
    if !artist.is_empty() && duration_ms > 0.0 {
        let exact_title = clean_title(title);
        if let Some(entry) = lrclib_exact_entry(title, artist, duration_ms, "").await {
            let has_sync = entry
                .get("syncedLyrics")
                .and_then(|v| v.as_str())
                .map(|body| has_lrc_timestamps(body))
                .unwrap_or(false);
            if has_sync
                && version_markers_compatible(
                    title,
                    entry.get("trackName").and_then(|v| v.as_str()).unwrap_or(""),
                )
            {
                let score = score_lrc_track(&entry, &exact_title, artist, duration_ms);
                if score >= 6.0 {
                    best = Some((score, entry));
                    best_source = Some("lrclib");
                }
            }
        }
    }

    let mut titles = vec![title.to_string()];
    for variant in title_variants(title) {
        if !titles.contains(&variant) {
            titles.push(variant);
        }
    }
    // Вариантов бывает много (слэш, отдельные слова) — по одному запросу на
    // каждый LRCLIB не любит, поэтому ограничиваемся самыми полезными.
    titles.truncate(6);

    let mut artists = vec![artist.to_string()];
    // Перезаливы подписывают трек своим ником («svetilnick»), а настоящий
    // исполнитель стоит в названии: «sometimes-mattyeux, princess chelsea».
    // Без этого LRCLIB ищется только по нику загрузчика, совпадений нет и
    // тайминги не находятся вовсе.
    for part in artists_from_title(title) {
        let part_lower = part.to_lowercase();
        if !artists.iter().any(|a| a.to_lowercase() == part_lower) {
            artists.push(part);
        }
    }
    for variant in artist_variants(artist).into_iter().take(1) {
        if !artists.contains(&variant) {
            artists.push(variant);
        }
    }
    // Пустой артист — это поиск только по названию; так тоже ищем.
    artists.push(String::new());
    artists.truncate(4);

    // --- Каскад LRCLIB с контролем дедлайна и счётчиком запросов ---
    'outer: for t in &titles {
        for a in &artists {
            // Источник на паузе после 429 — не тратим на него запросы.
            if source_is_cooling("lrclib") {
                break 'outer;
            }
            if Instant::now() >= deadline || requests > SYNCED_REQUEST_CAP {
                break 'outer;
            }
            let url = if a.is_empty() {
                format!("{LRCLIB_API}?track_name={}", encode_uri_component(t))
            } else {
                format!(
                    "{LRCLIB_API}?track_name={}&artist_name={}",
                    encode_uri_component(t),
                    encode_uri_component(a)
                )
            };

            let Ok(response) = HTTP
                .get(&url)
                .header("User-Agent", LRCLIB_UA)
                .header("Accept", "application/json")
                .timeout(LRCLIB_TIMEOUT)
                .send()
                .await
            else {
                continue;
            };
            requests += 1;

            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("lrclib", response.headers());
                break 'outer;
            }

            if !response.status().is_success() {
                continue;
            }

            let Ok(list) = response.json::<Value>().await else {
                continue;
            };

            let Some(items) = list.as_array() else {
                continue;
            };

            for entry in items {
                let Some(synced) = entry.get("syncedLyrics").and_then(|v| v.as_str()) else {
                    continue;
                };
                if synced.trim().chars().count() <= 20 {
                    continue;
                }

                // Та же проверка названия, что и для текста: иначе караоке
                // подхватит тайминги чужой песни того же исполнителя.
                if !lrc_title_matches(entry, title) {
                    continue;
                }

                // Ремикс/версия: если в названии трека есть маркер версии
                // (remix, mix, …), а у записи LRCLIB его нет — это другая
                // песня с другими словами, тайминги не подойдут. Исключение —
                // когда запись узнали по числу словами («4.30» и «Четыре
                // тридцать»): это точно тот же трек, только ремикс.
                let track_name = entry
                    .get("trackName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !numeral_equivalent(title, track_name)
                    && !version_markers_compatible(title, track_name)
                {
                    continue;
                }

                let score = score_lrc_track(entry, title, artist, duration_ms);
                if is_better_lrc(score, entry, &best, duration_ms) {
                    best = Some((score, entry.clone()));
                    best_source = Some("lrclib");
                }
            }

            // Точная запись из `/api/get` уже есть — общий поиск по вариантам
            // названия ничего лучше не даст.
            if best.as_ref().map(|(s, _)| *s >= 18.0).unwrap_or(false) {
                break 'outer;
            }
        }
    }

    // Второй проход — варианты написания с двоякими транслитерациями
    // («kashalot» → «cachalot»). Работает, только когда обычный поиск
    // ничего не нашёл; фильтры отбора не ослабляются.
    if best.is_none() {
        let variants = spelling_variants(title);
        if !variants.is_empty() {
            let spell_artists = [artist.to_string(), String::new()];
            'spell: for variant in &variants {
                for a in &spell_artists {
                    if source_is_cooling("lrclib") {
                        break 'spell;
                    }
                    let url = if a.is_empty() {
                        format!("{LRCLIB_API}?track_name={}", encode_uri_component(variant))
                    } else {
                        format!(
                            "{LRCLIB_API}?track_name={}&artist_name={}",
                            encode_uri_component(variant),
                            encode_uri_component(a)
                        )
                    };

                    let Ok(response) = HTTP
                        .get(&url)
                        .header("User-Agent", LRCLIB_UA)
                        .header("Accept", "application/json")
                        .timeout(LRCLIB_TIMEOUT)
                        .send()
                        .await
                    else {
                        continue;
                    };
                    requests += 1;

                    // Бюджет исчерпан — дальше запросы только тянут время.
                    if Instant::now() >= deadline || requests > SYNCED_REQUEST_CAP {
                        break 'spell;
                    }

                    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                        cool_down_source("lrclib", response.headers());
                        break 'spell;
                    }
                    if !response.status().is_success() {
                        continue;
                    }
                    let Ok(list) = response.json::<Value>().await else {
                        continue;
                    };
                    let Some(items) = list.as_array() else {
                        continue;
                    };

                    for entry in items {
                        let Some(synced) = entry.get("syncedLyrics").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if synced.trim().chars().count() <= 20 {
                            continue;
                        }

                        // Шлюз — по варианту запроса: он и привёл к записи.
                        if !lrc_title_matches(entry, variant) {
                            continue;
                        }

                        let track_name = entry
                            .get("trackName")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if !numeral_equivalent(title, track_name)
                            && !version_markers_compatible(title, track_name)
                        {
                            continue;
                        }

                        let score = score_lrc_track(entry, title, artist, duration_ms)
                            .max(score_lrc_track(entry, variant, artist, duration_ms));
                        if is_better_lrc(score, entry, &best, duration_ms) {
                            best = Some((score, entry.clone()));
                            best_source = Some("lrclib");
                        }
                    }

                    if best.as_ref().map(|(s, _)| *s >= 18.0).unwrap_or(false) {
                        break 'spell;
                    }
                }
            }
        }
    }

    // Fallback: Karalyr — LRCLIB-совместимый сервис с word-synced караоке.
    if best.is_none() && !source_is_cooling("karalyr") {
        let url = format!(
            "{}?track_name={}&artist_name={}&duration={}",
            KARALYR_API,
            encode_uri_component(title),
            encode_uri_component(artist),
            (duration_ms / 1000.0).round() as i64
        );
        if let Ok(response) = HTTP
            .get(&url)
            .header("User-Agent", LRCLIB_UA)
            .header("Accept", "application/json")
            .timeout(KARALYR_TIMEOUT)
            .send()
            .await
        {
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("karalyr", response.headers());
            }
            if response.status().is_success() {
                if let Ok(entry) = response.json::<Value>().await {
                    if let Some(synced) = entry.get("syncedLyrics").and_then(|v| v.as_str()) {
                        if synced.trim().chars().count() > 20 {
                            let track_name = entry
                                .get("trackName")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if lrc_title_matches(&entry, title)
                                && version_markers_compatible(title, track_name)
                                && lrc_artist_matches(&entry, title, artist)
                            {
                                best = Some((8.0, entry));
                                best_source = Some("karalyr");
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback: Lrcmux — агрегатор с word-level (Enhanced LRC) караоке.
    if best.is_none() && !source_is_cooling("lrcmux") {
        let url = format!(
            "https://api.lrcmux.dev/get?artist={}&title={}&format=lrc&level=word",
            encode_uri_component(artist),
            encode_uri_component(title)
        );
        if let Ok(response) = HTTP
            .get(&url)
            .header("User-Agent", LRCLIB_UA)
            .timeout(KARALYR_TIMEOUT)
            .send()
            .await
        {
            if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                cool_down_source("lrcmux", response.headers());
            }
            if response.status().is_success() {
                if let Ok(body) = response.text().await {
                    if body.trim().chars().count() > 20 && has_lrc_timestamps(&body) {
                        let entry = serde_json::json!({
                            "syncedLyrics": body,
                            "trackName": title,
                            "artistName": artist,
                            "duration": (duration_ms / 1000.0)
                        });
                        best = Some((8.0, entry));
                        best_source = Some("lrcmux");
                    }
                }
            }
        }
    }

    let mut result = match best {
        Some((score, entry)) if score >= 6.0 => {
            let synced = entry
                .get("syncedLyrics")
                .and_then(|v| v.as_str())
                .map(String::from);
            SyncedLyrics {
                found: true,
                title: entry
                    .get("trackName")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                artist: entry
                    .get("artistName")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                duration: entry.get("duration").and_then(|v| v.as_f64()),
                error: None,
                source: best_source.map(|s| s.to_string()),
                // Караоке слово-таймингов достаём прямо из строки: если в
                // ней есть пословные метки Enhanced LRC (`<mm:ss.xx>`) —
                // нормализуем и отдаём модель с точными границами слов.
                word_synced_lyrics: synced.as_deref().and_then(|body| {
                    crate::lyrics_formats::parse(body, duration_ms)
                        .ok()
                        .filter(|model| model.sync_type != "line")
                        .map(|model| crate::lyrics_formats::to_json(&model))
                }),
                synced_lyrics: synced,
            }
        }
        _ => SyncedLyrics::default(),
    };

    if !result.found {
        if let Some(rich) = rich_providers_lookup(title, artist, duration_ms, deadline, &mut requests).await {
            result = rich;
        }
    }

    // Раздельный TTL: попадание — 30 дней, промах — сутки, чтобы позже
    // появившиеся тайминги не ждали месяц.
    let key = if result.found {
        cache_key.clone()
    } else {
        format!("miss|{cache_key}")
    };
    if let Ok(value) = serde_json::to_value(&result) {
        cache_set(&SYNC_CACHE, key, value, LRCLIB_CACHE_LIMIT);
    }

    result
}

/// Rich-провайдеры слово-таймингов — порт `RichLyricsProviders` из NeDotify.
///
/// Каждый источник делает максимум один запрос внутри общего дедлайна и
/// лимита запросов. Ответ валидируется так же, как LRCLIB: совпадение
/// названия, артиста и длительности, разбор нормализатором форматов.
async fn rich_providers_lookup(
    title: &str,
    artist: &str,
    duration_ms: f64,
    deadline: Instant,
    requests: &mut usize,
) -> Option<SyncedLyrics> {
    // Unison: точный поиск по «артист + название», формат ttml/lrc/plain.
    if Instant::now() < deadline && *requests < SYNCED_REQUEST_CAP {
        if let Some(result) = unison_lookup(title, artist, duration_ms, deadline, requests).await {
            return Some(result);
        }
    }
    // Better Lyrics и SimpMusic из NeDotify сюда не включены: первому нужен
    // альбом, которого у треков SoundCloud нет, второй — только по video id
    // YouTube. Добавим, когда во фронте появятся эти метаданные.
    None
}

/// Запрос к Unison с проверкой confidence и идентичности — порт
/// `_unison_lookup` из NeDotify (без video id: SoundCloud-треков его нет).
async fn unison_lookup(
    title: &str,
    artist: &str,
    duration_ms: f64,
    deadline: Instant,
    requests: &mut usize,
) -> Option<SyncedLyrics> {
    if title.trim().is_empty() || artist.trim().is_empty() {
        return None;
    }

    let mut url = format!(
        "{}?song={}&artist={}",
        UNISON_API,
        encode_uri_component(title),
        encode_uri_component(artist)
    );
    if duration_ms > 0.0 {
        url.push_str(&format!("&duration={}", (duration_ms / 1000.0).round() as i64));
    }

    *requests += 1;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let timeout = UNISON_TIMEOUT.min(remaining);
    let Ok(response) = HTTP
        .get(&url)
        .header("User-Agent", LRCLIB_UA)
        .header("Accept", "application/json")
        .timeout(timeout)
        .send()
        .await
    else {
        return None;
    };
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        cool_down_source("unison", response.headers());
        return None;
    }
    if !response.status().is_success() {
        return None;
    }
    let Ok(body) = response.json::<Value>().await else {
        return None;
    };

    if body.get("success").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let Some(data) = body.get("data") else {
        return None;
    };

    // Поиск без video id: запись обязана представиться сама.
    let offered_title = data.get("song").and_then(|v| v.as_str()).unwrap_or("");
    let offered_artist = data.get("artist").and_then(|v| v.as_str()).unwrap_or("");
    if offered_title.is_empty() || offered_artist.is_empty() {
        return None;
    }

    // Уверенность: числовая 0..1 или уровневая строка. Без video id принимаем
    // только 0.8+ или «high» — как `_UNISON_MIN_CONFIDENCE` в NeDotify.
    match data.get("confidence") {
        Some(Value::Number(number)) => {
            let Ok(confidence) = number.as_f64().ok_or(()) else {
                return None;
            };
            if !(0.0..=1.0).contains(&confidence) || confidence < UNISON_MIN_CONFIDENCE {
                return None;
            }
        }
        Some(Value::String(level)) => {
            if level.trim().to_lowercase() != "high" {
                return None;
            }
        }
        _ => return None,
    }

    let offered_duration = data
        .get("duration")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(duration_ms / 1000.0);

    // Идентичность: те же проверки названия/артиста, что и для LRCLIB.
    let entry = serde_json::json!({
        "trackName": offered_title,
        "artistName": offered_artist,
        "duration": offered_duration,
        "syncedLyrics": data.get("lyrics").and_then(|v| v.as_str()).unwrap_or(""),
    });
    if !lrc_title_matches(&entry, title)
        || !lrc_artist_matches(&entry, title, artist)
        || (duration_ms > 0.0
            && (offered_duration * 1000.0 - duration_ms).abs() > 15_000.0)
    {
        return None;
    }

    let format = data
        .get("format")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    let Some(text) = data.get("lyrics").and_then(|v| v.as_str()) else {
        return None;
    };
    if text.trim().chars().count() <= 20 {
        return None;
    }

    if !matches!(format.as_str(), "ttml" | "lrc") {
        return None;
    }
    // Общий разбор с проверкой размера, монотонности и границ таймингов:
    // сырой TTML/LRC от стороннего сервиса не должен ронять приложение.
    let model = crate::lyrics_formats::parse(text, duration_ms).ok()?;
    if model.sync_type == "line" {
        // Обычный LRC и так умеем — смысла в Unison нет.
        return None;
    }

    Some(SyncedLyrics {
        found: true,
        synced_lyrics: Some(crate::lyrics_formats::to_lrc(&model)),
        word_synced_lyrics: Some(crate::lyrics_formats::to_json(&model)),
        title: Some(offered_title.to_string()),
        artist: Some(offered_artist.to_string()),
        duration: Some(offered_duration),
        error: None,
        source: Some("unison".to_string()),
    })
}

/// Кодирование строки для URL-параметра.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*'
            | b'\'' | b'(' | b')' => out.push(*byte as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_text() {
        // Скобочные приписки вырезаются: "(Original Song)" не мешает поиску.
        assert_eq!(normalize_text("I WANT (Original Song)"), "i want");
        assert_eq!(normalize_text("Don't Stop Me Now!"), "don t stop me now");
    }

    #[test]
    fn parses_http_date_from_retry_after() {
        // 06 Nov 1994 08:49:37 GMT = 784111777 секунд эпохи.
        assert_eq!(
            parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        // Устаревший формат RFC 850 с дефисами и двузначным годом.
        assert_eq!(
            parse_http_date("Sunday, 06-Nov-94 08:49:37 GMT"),
            Some(784_111_777)
        );
        // Мусор в заголовке не должен ломать поиск текста.
        assert_eq!(parse_http_date("soon"), None);
    }

    #[test]
    fn cleans_titles() {
        assert_eq!(clean_title("Track (prod. by X)"), "Track");
        assert_eq!(clean_title("Track [2024]"), "Track");
    }

    #[test]
    fn builds_title_variants() {
        let variants = title_variants("Артист - Песня (prod. by Someone)");
        assert!(variants.iter().any(|v| v == "Песня"));
        assert!(variants.iter().any(|v| v == "Артист"));
    }

    #[test]
    fn normalizes_ukrainian_spelling() {
        // «Гимн УКРАИНЫ» и «Гімн України» — одна песня в разных орфографиях:
        // сравнение должно видеть совпадение, а не разные слова.
        assert_eq!(normalize_text("Гімн України"), "гимн украини");
        assert_eq!(
            normalize_for_match("Гімн України"),
            normalize_for_match("Гимн УКРАИНЫ")
        );
        // В запросы «ы» уходит как есть: «ШИПЫ» не превращается в «шипи».
        assert_eq!(normalize_text("Гимн УКРАИНЫ"), "гимн украины");
    }

    #[test]
    fn builds_ukrainian_variant() {
        // «ы» → «и», «и» после гласной → «ї», «и» после согласной → «і»:
        // ровно те замены, которые превращают «Гимн УКРАИНЫ» в «Гімн УКРАЇНИ».
        assert_eq!(
            ukrainian_variant("Гимн УКРАИНЫ").as_deref(),
            Some("Гімн УКРАЇНИ")
        );
        // Названия без «и/ы» украинский вариант не получают вовсе.
        assert_eq!(ukrainian_variant("kashalot"), None);
    }

    #[test]
    fn variants_include_ukrainian_spelling() {
        let variants = title_variants("Гимн УКРАИНЫ");
        assert!(
            variants.iter().any(|v| v == "Гімн УКРАЇНИ"),
            "нет украинского варианта: {variants:?}"
        );
    }

    #[test]
    fn accepts_ukrainian_spelled_entry() {
        // Реальный случай: трек «Гимн УКРАИНЫ» от загрузчика
        // Nodari Tsirikashvili, на LRCLIB запись лежит как
        // «Гімн України» у Златы Огневич. Артист другой, но название
        // многословное и совпадает целиком (с учётом орфографии) —
        // запись должна проходить порог караоке.
        let entry = serde_json::json!({
            "trackName": "Гімн України",
            "artistName": "Злата Огневич",
            "duration": 100.0
        });
        let score = score_lrc_track(
            &entry,
            "Гимн УКРАИНЫ",
            "Nodari Tsirikashvili",
            99_800.0,
        );
        assert!(score >= 6.0, "запись должна проходить порог 6, получили {score}");
    }

    #[test]
    fn decodes_entities() {
        assert_eq!(decode_html_entities("a &amp; b"), "a & b");
        assert_eq!(decode_html_entities("&#39;quoted&#39;"), "'quoted'");
    }

    #[test]
    fn extracts_genius_block() {
        let html = r#"<div data-lyrics-container="true">[Verse]<br>Hello world</div>"#;
        let text = extract_genius_lyrics(html);
        assert!(text.contains("Hello world"));
        assert!(!text.contains("<br>"));
    }

    #[test]
    fn detects_tempo_versions() {
        // Приписки, которыми перезаливают трек с другим темпом.
        assert!(is_tempo_modified("Track (speed up)"));
        assert!(is_tempo_modified("Track (slowed)"));
        assert!(is_tempo_modified("Track (slowed + reverb)"));
        assert!(is_tempo_modified("Track (slowed n reverb)"));
        assert!(is_tempo_modified("Track (ultra slowed)"));
        assert!(is_tempo_modified("Track [nightcore]"));
        assert!(is_tempo_modified("Track (sped up + reverb)"));
        assert!(is_tempo_modified("Track (daycore)"));
        assert!(is_tempo_modified("Track (hyperpop edit)"));
        assert!(is_tempo_modified("Track (glitchcore)"));
        assert!(is_tempo_modified("Track (chopped & screwed)"));
        assert!(is_tempo_modified("Track (chopped and screwed)"));
        assert!(is_tempo_modified("Track speed up"));

        // Обработка звука и громкость темп не меняют — караоке остаётся.
        assert!(!is_tempo_modified("Track (bass boosted)"));
        assert!(!is_tempo_modified("Track (8D)"));
        assert!(!is_tempo_modified("Track (1.25x)"));
        assert!(!is_tempo_modified("Track (reverb)"));
        assert!(!is_tempo_modified("Track (prod. by Someone)"));
        assert!(!is_tempo_modified("Track (Remix)"));
        assert!(!is_tempo_modified("Track (Live)"));
        assert!(!is_tempo_modified("Track [2024]"));
        assert!(!is_tempo_modified("Официантка - Папин Олимпос"));
    }

    #[test]
    fn strips_tempo_marks_for_search() {
        assert_eq!(strip_tempo_marks("Track (speed up)"), "Track");
        assert_eq!(
            strip_tempo_marks("Офицантка - Папин Олимпос (speed up)"),
            "Офицантка - Папин Олимпос"
        );
        assert_eq!(strip_tempo_marks("Track (slowed n reverb)"), "Track");
        // Без приписок название не меняется.
        assert_eq!(strip_tempo_marks("Track"), "Track");
    }

    #[test]
    fn tempo_variant_keeps_song_name() {
        // Для «Артист - Песня (speed up)» в вариантах должна появиться
        // чистая «Песня» — иначе Genius не найдёт оригинал.
        let variants = title_variants("Офицантка - Папин Олимпос (speed up)");
        assert!(variants.iter().any(|v| v == "Папин Олимпос"));
        assert!(variants.iter().any(|v| v == "Офицантка - Папин Олимпос"));
    }

    #[test]
    fn byebye_reupload_matches_stylized_artist_and_joined_title() {
        let titles = title_variants("emoslut666 bye bye HARDTEKK");
        let artists = artist_variants("zxvabeat");
        let song = serde_json::json!({
            "title": "byebye", "primary_artist": { "name": "emosl4t696" },
            "url": "https://genius.com/Emosl4t696-byebye-lyrics"
        });
        assert!(titles.contains(&"emoslut666 bye bye".to_string()), "{titles:?}");
        assert!(score_genius_song(&song, &titles, &artists) >= 13);

        for name in ["Another Artist", "emosl4t123", "emosl4t6969", "gorgon city",
            "Lil emosl4t696", "Lil emoslut666", "emoslut6669"] {
            let wrong = serde_json::json!({ "title": "byebye", "primary_artist": { "name": name } });
            assert!(score_genius_song(&wrong, &titles, &artists) < 5, "чужой артист {name}");
        }
        let unrelated = serde_json::json!({
            "title": "seat belt", "primary_artist": { "name": "emosl4t696" }
        });
        assert!(score_genius_song(&unrelated, &titles, &artists) < 5);
    }

    #[test]
    fn byebye_translation_is_not_original_even_with_same_artist() {
        let titles = title_variants("emoslut666 bye bye HARDTEKK");
        let artists = artist_variants("zxvabeat");
        for (title, url) in [
            ("byebye (Russian Translation)", "https://genius.com/Emosl4t696-byebye-russian-translation-lyrics"),
            ("byebye", "https://genius.com/Emosl4t696-byebye-russian-translation-lyrics"),
        ] {
            let translated = serde_json::json!({
                "title": title, "url": url, "primary_artist": { "name": "emosl4t696" }
            });
            assert!(score_genius_song(&translated, &titles, &artists) < 5);
        }
    }

    #[test]
    fn compact_titles_and_stylized_names_stay_narrow() {
        assert!(compact_title_matches("artist666 bye bye HARDTEKK", "byebye"));
        assert!(compact_title_matches("artist666 la la la", "lalala"));
        assert!(!compact_title_matches("bye artist666 bye", "byebye"));
        assert!(!compact_title_matches("emoslut666 bye (different song) bye HARDTEKK", "byebye"));
        assert!(!compact_title_matches("emoslut666 bye / bye HARDTEKK", "byebye"));
        assert!(!compact_title_matches("emoslut666 seatbelt (sample: bye bye) HARDTEKK", "byebye"));
        assert!(!compact_title_matches("emoslut666 seatbelt (sample [tag] bye bye) HARDTEKK", "byebye"));
        assert!(compact_title_matches("emoslut666 bye bye (remix)", "byebye"));
        assert!(!compact_title_matches("artist666 be on", "beon"));
        assert!(!compact_title_matches("artist666 seat belt", "seatbelt"));
        assert!(!compact_title_matches("artist666 bye bye", "bye bye"));
        assert!(stylized_artist_word_matches("emoslut666", "emosl4t696"));
        assert!(!stylized_artist_word_matches("emoslut666", "emosl4t123"));
        assert!(!stylized_artist_word_matches("emoslut666", "emosl4t6969"));
        assert!(!stylized_artist_word_matches("emoslut666", "emosl4t69"));
        assert!(!stylized_artist_word_matches("emoslut666", "unrelated696"));
        assert!(!artist_names_match("emoslut666", "emosl4t696"));

        let titles = title_variants("emoslut666 seatbelt HARDTEKK");
        let wrong = serde_json::json!({
            "title": "seatbelt", "primary_artist": { "name": "emosl4t696" }
        });
        assert!(score_genius_song(&wrong, &titles, &artist_variants("zxvabeat")) < 5);
        assert_eq!(title_variants("Hardtekk")[0], "Hardtekk");
    }

    #[test]
    fn translation_marker_does_not_hide_song_called_translation() {
        let song = serde_json::json!({
            "title": "Translation", "primary_artist": { "name": "Artist" },
            "url": "https://genius.com/Artist-translation-lyrics"
        });
        // Песня с названием «Translation» сама по себе не является переводом.
        assert!(!genius_translation_page(&song));
        assert!(score_genius_song(&song, &title_variants("Translation"),
            &artist_variants("Artist")) >= 13);
        let original = serde_json::json!({
            "title": "Lost in Translation", "primary_artist": { "name": "Artist" },
            "url": "https://genius.com/Artist-lost-in-translation-lyrics"
        });
        assert!(!genius_translation_page(&original));
        assert!(score_genius_song(&original, &title_variants("Lost in Translation"),
            &artist_variants("Artist")) >= 13);
        let translation_song_translated = serde_json::json!({
            "title": "Translation", "primary_artist": { "name": "Artist" },
            "url": "https://genius.com/Artist-translation-russian-translation-lyrics"
        });
        assert!(genius_translation_page(&translation_song_translated));
        let translated = serde_json::json!({
            "title": "byebye (Russian Translation)",
            "primary_artist": { "name": "emosl4t696" }
        });
        assert!(score_genius_song(&translated, &title_variants("byebye"),
            &artist_variants("emosl4t696")) < 5);
    }

    #[test]
    fn compares_words_with_one_typo() {
        // Перезаливы часто искажают название: одна опечатка не мешает.
        assert!(words_similar("официантка", "офицантка"));
        assert!(words_similar("олимпос", "олимпос"));
        assert!(!words_similar("олимпос", "олимпиада"));
        // Короткие слова сравниваем строго: «дом» и «дым» — разные песни.
        assert!(!words_similar("дом", "дым"));
        assert!(!words_similar("официантка", "пельмени"));
    }

    #[test]
    fn scores_typo_title_without_artist() {
        // Трек «Офицантка - Папин Олимпос (speed up)» от пользователя
        // «nsssive». На Genius песня зовётся «Официантка (Waitress)» и
        // принадлежит «Папин Олимпос». Ник перезаливщика там не встречается,
        // поэтому оценка держится на названии с поправкой на опечатку.
        let titles = title_variants("Офицантка - Папин Олимпос (speed up)");
        let artists = artist_variants("nsssive");

        let song = serde_json::json!({
            "title": "Официантка (Waitress)",
            "primary_artist": { "name": "Папин Олимпос (Papin Olympos)" }
        });

        let score = score_genius_song(&song, &titles, &artists);
        assert!(score >= 5, "ожидали не меньше 5, получили {score}");
    }

    #[test]
    fn splits_slash_and_hashtag() {
        // «RANE/ШИПЫ ONDA ANDAR #2016» на LRCLIB лежит как «RANE — ONDA
        // ANDAR»: без деления по слэшу и без метки «#2016» поиск пуст.
        let variants = title_variants("RANE/ШИПЫ ONDA ANDAR #2016");
        assert!(variants.iter().any(|v| v == "RANE"), "нет RANE: {variants:?}");
        assert!(
            variants.iter().any(|v| v == "RANE/ШИПЫ ONDA ANDAR"),
            "нет варианта без метки: {variants:?}"
        );
        assert!(variants.iter().any(|v| v == "ONDA"), "нет ONDA: {variants:?}");
        assert!(variants.iter().any(|v| v == "ANDAR"), "нет ANDAR: {variants:?}");
    }

    #[test]
    fn rejects_genius_wrong_artist_short_title() {
        // Genius по слову «RANE» отдаёт чужую «Rane — Anastasija», хотя в
        // названии трека назван другой исполнитель («… ONDA ANDAR»). Короткое
        // совпадение в одно слово не должно давать «уверенный» балл — иначе
        // блокируется LRCLIB с верной записью.
        let titles = title_variants("RANE/ШИПЫ ONDA ANDAR #2016");
        let artists = artist_variants("*");

        let wrong = serde_json::json!({
            "title": "Rane",
            "primary_artist": { "name": "Anastasija" }
        });
        let wrong_score = score_genius_song(&wrong, &titles, &artists);
        assert!(
            wrong_score < 5,
            "чужой исполнитель не должен давать уверенный балл, получили {wrong_score}"
        );

        // Верная запись с тем же названием и нужным артистом — проходит.
        let right = serde_json::json!({
            "title": "RANE",
            "primary_artist": { "name": "ONDA ANDAR" }
        });
        let right_score = score_genius_song(&right, &titles, &artists);
        assert!(
            right_score >= 5,
            "верный исполнитель должен давать уверенный балл, получили {right_score}"
        );
    }

    #[test]
    fn ignores_junk_artist() {
        // Звёздочка вместо артиста: с таким «артистом» LRCLIB не находит ничего.
        assert!(artist_variants("*").is_empty());
        assert!(artist_variants("***").is_empty());
        // Настоящий артист остаётся.
        assert!(artist_variants("ONDA ANDAR").contains(&"ONDA ANDAR".to_string()));
    }

    #[test]
    fn prefers_genius_artist_named_in_title() {
        // Трек «миномет нежеголь(The mortar)» от загрузчика pammperrrs.
        // На Genius есть и чужая «Миномёт» (другой исполнитель, точное
        // совпадение слова — 10 баллов), и верная «Миномёт (The Mortar)»
        // от Нежеголь (частичное совпадение — 6). Якорь по артисту из
        // названия («нежеголь» в названии ↔ «Нежеголь (Nezhegol)») должен
        // вытащить верную запись наверх, а чужую оставить позади.
        let titles = title_variants("миномет нежеголь(The mortar)");
        let artists = artist_variants("pammperrrs");

        let wrong = serde_json::json!({
            "title": "Миномёт",
            "primary_artist": { "name": "pammpers" }
        });
        let wrong_score = score_genius_song(&wrong, &titles, &artists);

        let right = serde_json::json!({
            "title": "Миномёт (The Mortar)",
            "primary_artist": { "name": "Нежеголь (Nezhegol)" }
        });
        let right_score = score_genius_song(&right, &titles, &artists);

        assert!(
            right_score > wrong_score,
            "верная запись ({right_score}) должна бить чужую ({wrong_score})"
        );
        assert!(
            right_score >= 13,
            "верная запись должна давать уверенный балл, получили {right_score}"
        );
    }

    #[test]
    fn matches_artist_inside_title() {
        // Артиста в теге нет, но он назван в названии: это сильный признак.
        let entry = serde_json::json!({
            "trackName": "RANE",
            "artistName": "ONDA ANDAR",
            "duration": 168.0
        });

        let score = score_lrc_track(&entry, "RANE/ШИПЫ ONDA ANDAR #2016", "*", 168_000.0);
        assert!(score >= 12.0, "ожидали не меньше 12, получили {score}");
    }

    #[test]
    fn rejects_unrelated_title() {
        // При поиске по одному слову («RANE») в выборку попадают чужие
        // песни. Название должно хоть как-то совпасть, иначе для
        // «Официантка - Папин Олимпос» побеждала бы песня «СХИ» того же
        // артиста с подходящей длительностью.
        let other = serde_json::json!({
            "trackName": "СХИ",
            "artistName": "Папин Олимпос",
            "duration": 143.0
        });
        assert!(!lrc_title_matches(&other, "Официантка - Папин Олимпос (speed up)"));

        let right = serde_json::json!({
            "trackName": "Официантка",
            "artistName": "Папин Олимпос",
            "duration": 146.0
        });
        assert!(lrc_title_matches(&right, "Официантка - Папин Олимпос (speed up)"));

        // «RANE» из склеенного названия — подходит.
        let rane = serde_json::json!({ "trackName": "RANE", "artistName": "ONDA ANDAR" });
        assert!(lrc_title_matches(&rane, "RANE/ШИПЫ ONDA ANDAR #2016"));
    }

    #[test]
    fn rane_lrc_candidates() {
        // Реальные записи из LRCLIB по запросу «RANE» (поиск по одному слову).
        // Проверяем, что нужная «RANE — ONDA ANDAR» бьёт чужие песни, которые
        // тоже проходят фильтр названия по слову «rane».
        let title = "RANE/ШИПЫ ONDA ANDAR #2016";

        let candidates = [
            serde_json::json!({ "trackName": "RANE", "artistName": "ONDA ANDAR", "duration": 168.0 }),
            serde_json::json!({ "trackName": "Rane", "artistName": "Dino Merlin", "duration": 250.88 }),
            serde_json::json!({ "trackName": "Rane", "artistName": "z i x", "duration": 189.0 }),
            serde_json::json!({ "trackName": "Rane", "artistName": "Anastasija", "duration": 171.0 }),
            serde_json::json!({ "trackName": "Rane", "artistName": "DJ Shone", "duration": 160.0 }),
        ];

        for c in &candidates {
            let matches = lrc_title_matches(c, title);
            let score = score_lrc_track(c, title, "*", 168_000.0);
            println!(
                "  -> match={matches} score={score:.1} | {} — {}",
                c["trackName"], c["artistName"]
            );
        }

        let right = score_lrc_track(&candidates[0], title, "*", 168_000.0);
        let anastasija = score_lrc_track(&candidates[3], title, "*", 168_000.0);
        assert!(
            right > anastasija,
            "ONDA ANDAR ({right}) должен бить Anastasija ({anastasija})"
        );
    }

    #[test]
    fn prefers_right_song_by_duration() {
        // «Rane» от Dino Merlin короче — при длительности 168 с побеждает
        // нужная запись, а не первая попавшаяся.
        let wrong = serde_json::json!({
            "trackName": "Rane",
            "artistName": "Dino Merlin",
            "duration": 4.0
        });
        let right = serde_json::json!({
            "trackName": "RANE",
            "artistName": "ONDA ANDAR",
            "duration": 168.0
        });

        let title = "RANE/ШИПЫ ONDA ANDAR #2016";
        let wrong_score = score_lrc_track(&wrong, title, "*", 168_000.0);
        let right_score = score_lrc_track(&right, title, "*", 168_000.0);

        assert!(
            right_score > wrong_score,
            "нужный трек должен победить: {right_score} против {wrong_score}"
        );
    }

    #[test]
    fn rejects_foreign_song_with_common_title() {
        // «Рассвет» — одно слово, на LRCLIB его носят десятки разных песен.
        // Для трека FORTUNA 812 (114 с) запись «Какая Разница» (121 с) чужая:
        // другой артист и другая длительность. Точное название не спасает.
        let wrong = serde_json::json!({
            "trackName": "Рассвет",
            "artistName": "Какая Разница",
            "duration": 121.0
        });
        let wrong_score = score_lrc_track(
            &wrong,
            "Рассвет (prod. cloudly006)",
            "FORTUNA 812",
            114_000.0,
        );
        assert!(
            wrong_score < 4.0,
            "чужая запись не должна проходить порог, получили {wrong_score}"
        );

        // Верная запись того же артиста — принимается.
        let right = serde_json::json!({
            "trackName": "Рассвет (Dawn)",
            "artistName": "FORTUNA 812",
            "duration": 114.0
        });
        let right_score = score_lrc_track(
            &right,
            "Рассвет (prod. cloudly006)",
            "FORTUNA 812",
            114_000.0,
        );
        assert!(
            right_score >= 6.0,
            "верная запись должна проходить, получили {right_score}"
        );
    }

    #[test]
    fn takes_artist_from_title_only_with_separator() {
        // Название без разделителя артиста не содержит. Иначе «Рассвет
        // (prod. cloudly006)» считался бы артистом «рассвет», и верная
        // страница Genius отбрасывалась бы как чужая.
        assert_eq!(artist_from_title("Рассвет (prod. cloudly006)"), None);
        assert_eq!(
            artist_from_title("Официантка - Папин Олимпос").as_deref(),
            Some("папин олимпос")
        );
        assert_eq!(
            artist_from_title("RANE/ШИПЫ ONDA ANDAR #2016").as_deref(),
            Some("шипы onda andar")
        );
    }

    #[test]
    fn rejects_short_title_inside_long_one() {
        // «truth yandere^^ (ultra slowed)» от загрузчика: на LRCLIB нашлась
        // чужая «Truth» Jaxomy. Одно слово из четырёх — не та песня, даже
        // если длительности совпали.
        let wrong = serde_json::json!({
            "trackName": "Truth",
            "artistName": "Jaxomy",
            "duration": 129.0
        });
        let score = score_lrc_track(
            &wrong,
            "truth yandere^^ (ultra slowed)",
            "elevenpillsbeforedisaster",
            129_000.0,
        );
        assert!(
            score < 4.0,
            "чужая «Truth» не должна проходить, получили {score}"
        );
    }

    #[test]
    fn rejects_single_word_without_duration() {
        // У записи «魔法使いの約束, Mili — Gluttony» длительность не указана.
        // Для «GLUTTONY» от Anor (97 с) это всё равно чужая песня: без
        // артиста и без длительности одного названия мало.
        let wrong = serde_json::json!({
            "trackName": "Gluttony",
            "artistName": "魔法使いの約束, Mili"
        });
        let score = score_lrc_track(&wrong, "GLUTTONY", "Anor", 97_000.0);
        assert!(
            score < 4.0,
            "чужая «Gluttony» не должна проходить, получили {score}"
        );
    }

    #[test]
    fn keeps_distinctive_title_from_other_uploader() {
        // Перезалив/ремикс: артист в теге загрузчика не совпадает, длительность
        // отличается, но название многословное и уникальное — текст тот же.
        let entry = serde_json::json!({
            "trackName": "ВЫЗВАЛ ШЛЮХУ",
            "artistName": "Школа №134",
            "duration": 172.0
        });
        let score = score_lrc_track(
            &entry,
            "Вызвал шлюху x mylancore",
            "qwzbtw0",
            152_000.0,
        );
        assert!(score >= 6.0, "ожидали не меньше 6, получили {score}");
    }

    #[test]
    fn accepts_latin_title_with_russian_subtitle() {
        // «Superfresh Деньги падают с небес (larp vers)» от derea283eg:
        // на Genius песня называется только «SUPERFRESH» (ELLA), русского
        // пояснения там нет. Первое слово названия — латиницей, остальное
        // по-русски, поэтому страница считается точной.
        let titles = title_variants("Superfresh Деньги падают с небес (larp vers)");
        let artists = artist_variants("derea283eg");

        let ella = serde_json::json!({
            "title": "SUPERFRESH",
            "primary_artist": { "name": "ELLA" }
        });
        let score = score_genius_song(&ella, &titles, &artists);
        assert!(
            score >= 5,
            "верная страница не должна отсеиваться, получили {score}"
        );

        // Чужая песня с тем же общим словом по-прежнему мимо.
        let other = serde_json::json!({
            "title": "Superfresh Forever",
            "primary_artist": { "name": "Jamiroquai" }
        });
        let other_score = score_genius_song(&other, &titles, &artists);
        assert!(
            other_score < 5,
            "чужая «Superfresh Forever» не должна проходить, получили {other_score}"
        );
    }

    #[test]
    fn rejects_latin_prefix_without_russian_subtitle() {
        // Латинский хвост — не пояснение: «truth yandere^^ (ultra slowed)»
        // нельзя принимать по первому слову «truth».
        assert!(latin_prefix_of_title("truth yandere^^ (ultra slowed)").is_none());
        assert!(latin_prefix_of_title("GLUTTONY").is_none());
        assert_eq!(
            latin_prefix_of_title("Superfresh Деньги падают с небес").as_deref(),
            Some("superfresh")
        );
    }

    #[test]
    fn bassboost_variants_preserve_title_and_tempo() {
        for mark in ["бассбуст", "басбуст", "басс буст", "bassboost", "bass boosted", "bassbust"] {
            let raw = format!("август {mark}");
            let titles = title_variants(&raw);
            assert_eq!(titles[0], raw);
            assert!(titles.iter().any(|title| title == "август"), "{titles:?}");
            assert!(!is_tempo_modified(&raw));
        }
        assert_eq!(title_variants("Bassboost")[0], "Bassboost");
        assert!(!genius_description_candidate(&serde_json::json!({"title": "anthem"}), "Bassboost anthem"));
    }

    #[test]
    fn description_candidates_have_separate_bounded_budget() {
        let titles = title_variants("август бассбуст");
        let artists = artist_variants("uploader");
        let ranked: Vec<_> = (0..9).map(|id| (5, serde_json::json!({
            "id": id, "title": "Август", "primary_artist": {"name": format!("Artist {id}")}
        }))).collect();
        let candidates = genius_page_candidates(ranked, &titles, &artists);
        assert_eq!(candidates.len(), 5);
        assert_eq!(candidates[3]["id"], 3); // Четвёртый оригинал не вытеснен.
        assert_eq!(candidates[4]["id"], 4);
        let regular: Vec<_> = (0..9).map(|id| (18, serde_json::json!({
            "id": id, "title": "Август", "primary_artist": {"name": "uploader"}
        }))).collect();
        assert_eq!(genius_page_candidates(regular, &titles, &artists).len(), 3);
    }

    #[test]
    fn lyric_search_phrases_skip_links_and_short_lines() {
        let phrases = lyric_search_phrases(
            "https://example.com/a-long-url-path\n#track promo\nКороткая фраза тут\nКто-то утром нарисует хуй на щеке неудачника\nЭто типичная вечеринка с бассейном и прыгаю в одежде",
        );
        assert_eq!(phrases.len(), 2);
        assert_eq!(phrases[0], "кто то утром нарисует хуй на щеке неудачника");
        assert_eq!(phrases[1], "это типичная вечеринка с бассейном и прыгаю в одежде");
    }

    #[test]
    fn title_lyric_phrases_focus_on_song_part_not_uploader() {
        let phrases = title_lyric_search_phrases("fortexe - школьная вечеринка x mylancore");
        assert!(phrases.iter().any(|phrase| phrase == "школьная вечеринка"));
        assert!(phrases.iter().all(|phrase| !phrase.contains("fortexe")));
        assert!(phrases.iter().all(|phrase| !phrase.contains("mylancore")));
    }

    #[test]
    fn genius_url_validation_is_strict() {
        assert!(is_genius_url("https://genius.com/Artist-song-lyrics"));
        assert!(is_genius_url("https://www.genius.com/Artist-song-lyrics"));
        assert!(!is_genius_url("http://genius.com/Artist-song-lyrics"));
        assert!(!is_genius_url("https://genius.com@evil.example/"));
        assert!(!is_genius_url("https://genius.com.evil.example/"));
        assert!(!is_genius_url("https://evil.example/genius.com/"));
        assert!(!is_genius_url("file:///C:/Windows/win.ini"));
    }

    #[test]
    fn extracts_lyrics_after_non_div_marker_terminates() {
        // Маркер в span после закрытого div: раньше from не сдвигался и
        // цикл бесконечно добавлял один и тот же блок.
        let html = r#"<div></div><span data-lyrics-container="true">x</span>"#;
        let text = extract_genius_lyrics(html);
        assert!(text.is_empty());
    }

    #[test]
    fn lyrics_search_result_requires_actual_phrase_in_page() {
        let mut song = serde_json::json!({"title": "Несвязанное название", "primary_artist": {"name": "Неизвестный артист"}});
        song["__soundwave_lyric_query"] = Value::String(
            "кто то утром нарисует хуй на щеке неудачника".to_string(),
        );
        assert!(search_lyrics_confirmed(
            &song,
            "Кто-то утром нарисует хуй на щеке неудачника"
        ));
        assert!(!search_lyrics_confirmed(&song, "Это текст совершенно другой песни"));
    }

    #[test]
    fn description_verification_does_not_weaken_genius_scoring() {
        let original = serde_json::json!({
            "title": "Август (August)", "primary_artist": {"name": "Intelligency"}
        });
        let title = "август бассбуст";
        assert!(score_genius_song(&original, &title_variants(title), &artist_variants("ezhaxx.cc")) < 5);
        assert!(genius_description_candidate(&original, title));
        for wrong in ["August (English Version)", "Август навсегда", "Август (English Translation)",
            "Август (English Version)", "Август (Remix)", "Август (Slowed)", "Август (pa-belarusku version)"] {
            let song = serde_json::json!({"title": wrong, "primary_artist": {"name": "Intelligency"}});
            assert!(!genius_description_candidate(&song, title), "{wrong}");
        }
        assert!(!genius_description_candidate(&original, "август - Another Artist"));
        // Не разрешаем матч по отдельному слову многословного названия.
        assert!(!genius_description_candidate(&original, "август где нас нет"));
        let description = "Первая длинная строка для проверки\nВторая длинная строка тоже совпадает";
        let lyrics = "[Куплет]\nПервая длинная строка для проверки (бэк-вокал)\nВторая длинная строка тоже совпадает";
        assert!(description_confirms_lyrics(description, lyrics));
        assert!(!description_confirms_lyrics(description, "Совсем другая песня на том же языке"));
        assert!(!description_confirms_lyrics("Первая длинная строка для проверки", lyrics));
        assert!(!description_confirms_lyrics("Первая длинная строка для проверки\nПервая длинная строка для проверки", lyrics));
        assert!(!description_confirms_lyrics("Строка\nЕщё строка", lyrics));
        assert!(!description_confirms_lyrics("Первая длинная строка для проверки\nПервая длинная строка для проверки", "Первая длинная строка для проверки"));
    }

    #[test]
    fn rejects_common_genius_title_without_artist() {
        // Для «GLUTTONY» от Anor на Genius нет верной страницы, зато есть
        // чужие песни с тем же однословным названием. Без совпадения
        // артиста такую запись принимать нельзя.
        let titles = title_variants("GLUTTONY");
        let artists = artist_variants("Anor");

        let wrong = serde_json::json!({
            "title": "Gluttony",
            "primary_artist": { "name": "Andrew Hulshult" }
        });

        let score = score_genius_song(&wrong, &titles, &artists);
        assert!(
            score < 5,
            "чужая «Gluttony» не должна проходить, получили {score}"
        );
    }

    #[test]
    fn accepts_truth_yandere_by_real_artist() {
        // Перезалив «truth yandere^^ (ultra slowed)» от elevenpills-
        // beforedisaster: на Genius песня лежит у akkiemi. Артист в теге
        // не совпадает, но название многословное и точное — текст верный.
        let titles = title_variants("truth yandere^^ (ultra slowed)");
        let artists = artist_variants("elevenpillsbeforedisaster");

        let right = serde_json::json!({
            "title": "truth yandere^^",
            "primary_artist": { "name": "akkiemi" }
        });

        let score = score_genius_song(&right, &titles, &artists);
        assert!(
            score >= 5,
            "верная страница должна проходить, получили {score}"
        );
    }

    #[test]
    fn reads_title_and_artist_from_genius_page() {
        // Ссылка из ручной привязки: `<meta property="og:title">` пишет
        // «Исполнитель – Название Lyrics», название нужно и для показа, и
        // для поиска таймингов в LRCLIB.
        let html = r#"<meta property="og:title" content="INSTASAMKA &amp; Ольга Бузова (Olga Buzova) – Я хочу (I Want) Lyrics" />"#;
        let (title, artist) = genius_page_meta(html);
        assert_eq!(title.as_deref(), Some("Я хочу (I Want)"));
        assert_eq!(
            artist.as_deref(),
            Some("INSTASAMKA & Ольга Бузова (Olga Buzova)")
        );

        // Без разделителя название остаётся целым, исполнителя нет.
        let plain = r#"<meta property="og:title" content="Just A Song Lyrics" />"#;
        let (title, artist) = genius_page_meta(plain);
        assert_eq!(title.as_deref(), Some("Just A Song"));
        assert!(artist.is_none());

        // Страница без og:title не должна падать.
        assert_eq!(genius_page_meta("<html></html>"), (None, None));
    }

    #[test]
    fn finds_fortuna_dawn_on_genius() {
        // «Рассвет (prod. cloudly006)» от FORTUNA 812: приписка в скобках
        // мешает поисковому запросу, но чистое название плюс артист находят
        // верную страницу Genius «Рассвет (Dawn)».
        let titles = title_variants("Рассвет (prod. cloudly006)");
        let artists = artist_variants("FORTUNA 812");

        let song = serde_json::json!({
            "title": "Рассвет (Dawn)",
            "primary_artist": { "name": "FORTUNA 812" }
        });

        let score = score_genius_song(&song, &titles, &artists);
        assert!(
            score >= 13,
            "верная страница должна давать уверенный балл, получили {score}"
        );
    }

    #[test]
    fn transliterates_native_title_for_genius() {
        // «Anguish - Красавица» на Genius озаглавлена латиницей:
        // «ANGUISH — Krasavitsa (Remix)». Без варианта-транслита название
        // не совпадает ни с чем.
        let titles = title_variants("Anguish - Красавица (Ремикс) [muzson_com]");
        assert!(
            titles.iter().any(|t| t == "krasavitsa"),
            "нет транслита среди вариантов: {titles:?}"
        );
    }

    #[test]
    fn finds_krasavitsa_remix_by_transliteration() {
        let titles = title_variants("Anguish - Красавица (Ремикс) [muzson_com]");
        let artists = artist_variants("Gradoxi");

        let song = serde_json::json!({
            "title": "Krasavitsa (Remix)",
            "primary_artist": { "name": "ANGUISH" }
        });

        let score = score_genius_song(&song, &titles, &artists);
        assert!(
            score >= 13,
            "страница ремикса должна проходить, получили {score}"
        );
    }

    #[test]
    fn rejects_same_uploader_other_song_on_lrclib() {
        // «ШИПЫ/onda andar $chool Репак» от «essencé»: на LRCLIB под тем же
        // ником лежит другая песня «ШИПЫ Vandal+» (77 с против 73,9 с).
        // Совпали ник и длительность, а из названия — одно слово из пяти,
        // причём это исполнитель, а не песня.
        let entry = serde_json::json!({
            "trackName": "ШИПЫ Vandal+",
            "artistName": "essencé",
            "duration": 77.0
        });

        let score = score_lrc_track(
            &entry,
            "ШИПЫ/onda andar $chool Репак",
            "essencé",
            73_894.0,
        );
        assert!(
            score < 6.0,
            "чужая песня того же ника не должна проходить, получили {score}"
        );
    }

    #[test]
    fn accepts_renamed_reupload_from_genius_title_coverage() {
        // «ONDA ANDAR song of beetles #2016» от kashiraaa: на Genius страница
        // «Type-0 — Song of the Beetles» — и артист, и название другие, но
        // название страницы целиком вкладывается в название трека. Такая
        // страница должна проходить порог приёма (5).
        let song = serde_json::json!({
            "title": "Song of the Beetles",
            "primary_artist": { "name": "Type-0" }
        });
        let titles = vec![
            "ONDA ANDAR song of beetles #2016 prod. onda ondar".to_string(),
        ];
        let artists = vec!["kashiraaa".to_string()];

        let score = score_genius_song(&song, &titles, &artists);
        assert!(score >= 5, "страница должна проходить, получили {score}");
    }

    #[test]
    fn rejects_the_temptations_my_girl() {
        // «The Temptations — My Girl»: имя группы похоже на слово
        // «temptation» из названия трека, но песня совсем другая. Бонус за
        // артиста в названии не должен вытягивать её выше порога, когда
        // само название не совпало.
        let titles = title_variants("temptation (OUT NOW ON SPOTIFY)");
        let artists = artist_variants("gorgon");

        let song = serde_json::json!({
            "title": "My Girl",
            "primary_artist": { "name": "The Temptations" }
        });

        let score = score_genius_song(&song, &titles, &artists);
        assert!(
            score < 5,
            "чужая песня не должна проходить, получили {score}"
        );
    }

    #[test]
    fn separates_collaboration_artists_from_similar_names() {
        // «k0vertessence» и «k0vertessence; B4YLUm» — один и тот же исполнитель.
        assert!(artist_names_match("k0vertessence", "k0vertessence; B4YLUm"));
        assert!(artist_names_match("k0vertessence", "k0vertessence, B4YLUm"));
        assert!(artist_names_match("k0vertessence", "k0vertessence feat. B4YLUm"));
        // «gorgon» и «Gorgon City» — разные исполнители: «city» часть имени,
        // а не второй участник коллаборации.
        assert!(!artist_names_match("gorgon", "Gorgon City"));
        assert!(!artist_names_match("Gorgon City", "gorgon"));
        // Опечатка в одном слове — совпадение.
        assert!(artist_names_match("k0vertesence", "k0vertessence"));
    }

    #[test]
    fn rejects_gorgon_city_temptation() {
        // Трек «gorgon — temptation (OUT NOW ON SPOTIFY)» (133 с). На Genius и
        // LRCLIB нашлась чужая «Gorgon City — Sweet Temptation»: «gorgon»
        // входило в «gorgon city», «temptation» — в «sweet temptation».
        // Текст этой песни чужой, поэтому обе оценки должны быть ниже порога.
        let titles = title_variants("temptation (OUT NOW ON SPOTIFY)");
        let artists = artist_variants("gorgon");

        let genius = serde_json::json!({
            "title": "Sweet Temptation",
            "primary_artist": { "name": "Gorgon City" }
        });
        let genius_score = score_genius_song(&genius, &titles, &artists);
        assert!(
            genius_score < 4,
            "чужая страница Genius не должна проходить, получили {genius_score}"
        );

        let lrc = serde_json::json!({
            "trackName": "Sweet Temptation",
            "artistName": "Gorgon City",
            "duration": 133.0
        });
        let lrc_score = score_lrc_track(
            &lrc,
            "temptation (OUT NOW ON SPOTIFY)",
            "gorgon",
            133_000.0,
        );
        assert!(
            lrc_score < 6.0,
            "чужие тайминги LRCLIB не должны проходить, получили {lrc_score}"
        );
    }

    #[test]
    fn rejects_vibecoder_remix_of_eight_mile() {
        // «8 миля (вайбкодер remix)» raveisdead: на LRCLIB лежит оригинал
        // «8 миля» madk1d той же длительности, но слова другие. Запись
        // должна отсеиваться по маркеру версии.
        assert!(
            !version_markers_compatible("8 миля (вайбкодер remix)", "8 миля"),
            "маркер версии несовместим, но функция пропустила"
        );
        // «восемь» — не эквивалент «8 миля»: число не занимает название целиком.
        assert!(
            !numeral_equivalent("8 миля (вайбкодер remix)", "8 миля"),
            "числительное не должно делать чужой ремикс «своим»"
        );
    }

    #[test]
    fn spells_number_title_for_search() {
        // «4.30 (hardstyle remix)» — это ремикс «Четыре тридцать» Violetta
        // Sokolova. Без варианта словами запись не находится ни по одному
        // слову: цифры и слова не пересекаются.
        let spelled = spelled_number_variant("4.30 (hardstyle remix) by rxvxngxr_");
        assert_eq!(spelled.as_deref(), Some("четыре тридцать"));

        let titles = title_variants("4.30 (hardstyle remix) by rxvxngxr_");
        assert!(
            titles.iter().any(|t| t == "четыре тридцать"),
            "нет варианта словами: {titles:?}"
        );
    }

    #[test]
    fn builds_spelling_variants_for_kashalot() {
        // «Кашалот» перезаливы пишут kashalot, группа — cachalot:
        // К даёт k или c, ш — sh или ch. Вариант «cachalot» обязан
        // появиться, иначе LRCLIB по запросу «kashalot» пуст.
        let variants = spelling_variants("kashalot ondaandar");
        assert!(
            variants.iter().any(|v| v == "cachalot"),
            "нет варианта cachalot: {variants:?}"
        );
        assert!(
            variants.iter().any(|v| v == "kachalot"),
            "нет варианта kachalot: {variants:?}"
        );
    }

    #[test]
    fn builds_spelling_variants_for_cyrillic_title() {
        // Реальный перезалив называется «кашалот-ondaandar» — кириллицей.
        // Без транслитерации слова замены sh/k не срабатывают, и вариант
        // «cachalot» не появляется вовсе: LRCLIB по кириллице пуст.
        let variants = spelling_variants("кашалот-ondaandar");
        assert!(
            variants.iter().any(|v| v == "cachalot"),
            "нет варианта cachalot для кириллицы: {variants:?}"
        );
        assert!(
            variants.iter().any(|v| v == "kashalot"),
            "нет транслита kashalot: {variants:?}"
        );
    }

    #[test]
    fn cyrillic_reupload_scores_above_threshold() {
        // Сквозная проверка: кириллическое название + ник загрузившего в теге
        // артиста. Запись «cachalot» ONDA ANDAR должна проходить порог 4.0
        // за счёт слитного артиста в названии и совпадения длительности.
        let entry = serde_json::json!({
            "trackName": "cachalot",
            "artistName": "ONDA ANDAR",
            "duration": 120.685
        });
        let score = score_lrc_track(&entry, "кашалот-ondaandar", "マップトッシュ(ma5toch)", 120_046.0);
        assert!(score >= 4.0, "кириллический перезалив не проходит порог: {score}");
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_cyrillic_kashalot() {
        // Реальный перезалив «кашалот-ondaandar» (кириллица) от nik загрузившего.
        // Оригинал на LRCLIB — «cachalot» ONDA ANDAR. Без транслитерации слова
        // в spelling_variants вариант «cachalot» не строился и поиск был пуст.
        let result = get_lyrics("кашалот-ondaandar", "マップトッシュ(ma5toch)", "", 120_046.0).await;

        assert!(result.found, "текст не найден: {:?}", result.error);
        assert_eq!(
            result.title.as_deref(),
            Some("cachalot"),
            "найден чужой трек: {:?} — {:?}",
            result.title,
            result.artist
        );
        assert_eq!(result.artist.as_deref(), Some("ONDA ANDAR"));
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[test]
    fn accepts_artist_glued_into_reupload_title() {
        // «cachalot ondaandar» = «Кашалот» + ONDA ANDAR, пробел потерялся.
        // Артист записи написан в названии слитно — запись своя, хотя тег
        // артиста трека («why-sky») с настоящим исполнителем не связан.
        let entry = serde_json::json!({
            "trackName": "cachalot",
            "artistName": "ONDA ANDAR",
            "duration": 121.0
        });
        assert!(
            lrc_artist_matches(&entry, "kashalot ondaandar", "why-sky"),
            "слитный артист в названии не распознан"
        );

        let score = score_lrc_track(&entry, "kashalot ondaandar", "why-sky", 121_000.0);
        assert!(score >= 6.0, "запись должна проходить, получили {score}");
    }

    #[test]
    fn accepts_original_of_number_titled_remix() {
        // Запись оригинала: название словами, артист другой (ремикс залил
        // rxvxngxr_), длительность совпадает с ремиксом. Такая запись должна
        // проходить и для текста (порог 4), и для караоке (порог 6).
        let entry = serde_json::json!({
            "trackName": "Четыре тридцать",
            "artistName": "Violetta Sokolova",
            "duration": 136.0
        });
        let title = "4.30 (hardstyle remix) by rxvxngxr_";
        let artist = "rxvxngxr_";

        assert!(
            lrc_title_matches(&entry, title),
            "число словами должно узнаваться в шлюзе названия"
        );
        let score = score_lrc_track(&entry, title, artist, 136_000.0);
        assert!(score >= 6.0, "оригинал ремикса должен проходить, получили {score}");
    }

    #[test]
    fn number_equivalence_needs_full_number() {
        // «восемь» из «8 миля» не делает чужую запись своей: эквивалентность
        // работает, только когда число — само название.
        assert!(!numeral_equivalent("8 миля (вайбкодер remix)", "Восемь миля"));
        assert!(numeral_equivalent("4:30", "Четыре тридцать (Four Thirty)"));
        assert!(!numeral_equivalent("улица 8", "восемь"));
    }

    #[test]
    fn accepts_collaboration_lrc_record() {
        // Верная запись: артист в теге трека один, у записи — коллаборация.
        let entry = serde_json::json!({
            "trackName": "что тебя гложет",
            "artistName": "k0vertessence; B4YLUm",
            "duration": 153.0
        });
        let score = score_lrc_track(&entry, "что тебя гложет", "k0vertessence", 153_000.0);
        assert!(score >= 6.0, "верная запись должна проходить, получили {score}");
    }

    #[test]
    fn strips_file_extension_from_title() {
        // «cachalot.mp3» на Genius зовётся «cachalot»: расширение мешает
        // поиску, а вариант без него обязан появиться среди названий.
        let titles = title_variants("ondra adar - cachalot.mp3 (ты не про всех, как и я тоже)");
        assert!(
            titles.iter().any(|t| t == "cachalot"),
            "нет варианта без расширения: {titles:?}"
        );
    }

    #[test]
    fn finds_cachalot_with_typo_in_artist_name() {
        // «ondra adar - cachalot.mp3 (ты не про всех, как и я тоже)» от
        // «alisa-prishhenko»: на Genius песня лежит как «ONDA ANDAR —
        // cachalot». Ник загрузчика чужой, а имя артиста в названии
        // искажено двумя опечатками в коротких словах («ondra», «adar»).
        let titles = title_variants("ondra adar - cachalot.mp3 (ты не про всех, как и я тоже)");
        let artists = artist_variants("alisa-prishhenko");

        let song = serde_json::json!({
            "title": "cachalot",
            "primary_artist": { "name": "ONDA ANDAR" }
        });

        let score = score_genius_song(&song, &titles, &artists);
        assert!(
            score >= 5,
            "верная страница должна проходить, получили {score}"
        );
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_august_bassboost_original() {
        // Метаданные перезалива: не slug URL и не предполагаемая длительность.
        let description = "Мама стерпит, Бог простит\nВыживают лопасти\nБатарейки под язык\nМой добрый мир ко мне привык";
        let result = get_lyrics("август бассбуст", "ezhaxx.cc", description, 183_631.0).await;
        assert!(result.found, "текст не найден: {:?}", result.error);
        assert_eq!(result.url.as_deref(), Some("https://genius.com/Intelligency-august-lyrics"));
        assert_eq!(result.artist.as_deref(), Some("Intelligency"));
        assert!(description_confirms_lyrics(description, result.lyrics.as_deref().unwrap_or("")));
        eprintln!("найден оригинал: {:?} — {:?}, {:?}", result.title, result.artist, result.url);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_byebye_hardtekk_original() {
        let result = get_lyrics("emoslut666 bye bye HARDTEKK", "zxvabeat", "", 0.0).await;
        assert!(result.found, "текст не найден: {:?}", result.error);
        assert_eq!(result.url.as_deref(), Some("https://genius.com/Emosl4t696-byebye-lyrics"));
        assert_eq!(result.artist.as_deref().map(str::to_lowercase).as_deref(), Some("emosl4t696"));
        assert!(result.lyrics.as_deref().is_some_and(|text| !text.trim().is_empty()));
        eprintln!("найден оригинал: {:?} — {:?}, {:?}", result.title, result.artist, result.url);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_cachalot_by_typo_in_artist() {
        let result = get_lyrics(
            "ondra adar - cachalot.mp3 (ты не про всех, как и я тоже)",
            "alisa-prishhenko",
            "Ты не про всех, как и я тоже. услышь как шипит моя кожа.",
            0.0,
        )
        .await;

        assert!(result.found, "текст не найден: {:?}", result.error);
        let lyrics = result.lyrics.unwrap_or_default();
        assert!(
            lyrics.to_lowercase().contains("как и я тоже"),
            "найден чужой текст: {:?} — {:?}",
            result.title,
            result.artist
        );
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_ukrainian_anthem() {
        // «Гимн УКРАИНЫ» (99,8 с) от Nodari Tsirikashvili: на LRCLIB записи
        // лежат только в украинской орфографии («Гімн України»), тайминги
        // обязаны найтись через вариант орфографии в поиске.
        let result = get_synced_lyrics(
            "Гимн УКРАИНЫ",
            "Nodari Tsirikashvili",
            99_808.0,
        )
        .await;

        assert!(result.found, "тайминги не найдены: {:?}", result.error);
        let synced = result.synced_lyrics.clone().unwrap_or_default();
        assert!(
            has_lrc_timestamps(&synced),
            "в найденной записи нет таймингов"
        );
        let title = result.title.clone().unwrap_or_default();
        assert!(
            normalize_for_match(&title).contains("гимн"),
            "найден чужой трек: {:?} — {:?}",
            result.title,
            result.artist
        );
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_sometimes_plain_finds_right_song() {
        // «sometimes-mattyeux, princess chelsea» от загрузчика svetilnick:
        // верная запись на LRCLIB — «Sometimes» от Mattyeux/Princess Chelsea,
        // а на Genius однословное «sometimes» тянет чужие песни.
        let result = get_lyrics(
            "sometimes-mattyeux, princess chelsea",
            "svetilnick",
            "",
            199_783.0,
        )
        .await;

        assert!(result.found, "текст не найден: {:?}", result.error);
        let title = result.title.clone().unwrap_or_default().to_lowercase();
        let artist = result.artist.clone().unwrap_or_default().to_lowercase();
        assert!(
            title.contains("mattyeux") || artist.contains("mattyeux"),
            "найден чужой текст: {:?} — {:?} ({:?})",
            result.title,
            result.artist,
            result.source
        );
        eprintln!(
            "найдено: {:?} — {:?} (источник {:?})",
            result.title, result.artist, result.source
        );
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_sometimes_sync_finds_right_song() {
        let result = get_synced_lyrics(
            "sometimes-mattyeux, princess chelsea",
            "svetilnick",
            199_783.0,
        )
        .await;

        assert!(result.found, "тайминги не найдены: {:?}", result.error);
        let title = result.title.clone().unwrap_or_default().to_lowercase();
        let artist = result.artist.clone().unwrap_or_default().to_lowercase();
        assert!(
            title.contains("mattyeux") || artist.contains("mattyeux"),
            "найден чужой трек: {:?} — {:?}",
            result.title,
            result.artist
        );
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_love_potions() {
        let result = get_lyrics(
            "Love Potions (feat. Princess Paparazzi)",
            "BJ Lips",
            "",
            173_000.0,
        )
        .await;

        assert!(result.found, "текст не найден: {:?}", result.error);
        let artist = result.artist.clone().unwrap_or_default().to_lowercase();
        assert!(
            artist.contains("bj lips"),
            "найден чужой текст: {:?} — {:?}",
            result.title,
            result.artist
        );
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_finds_krasavitsa_remix() {
        let result = get_lyrics(
            "Anguish - Красавица (Ремикс) [muzson_com]",
            "Gradoxi",
            "",
            139_000.0,
        )
        .await;

        assert!(result.found, "текст не найден: {:?}", result.error);
        let title = result.title.clone().unwrap_or_default().to_lowercase();
        let artist = result.artist.clone().unwrap_or_default().to_lowercase();
        assert!(
            title.contains("krasavitsa") || artist.contains("anguish"),
            "найден чужой текст: {:?} — {:?}",
            result.title,
            result.artist
        );
        eprintln!("найдено: {:?} — {:?}", result.title, result.artist);
    }

    #[tokio::test]
    #[ignore = "ходит в сеть: запускать вручную, когда проверяем живой поиск"]
    async fn live_rejects_gorgon_city_temptation() {
        let result = get_lyrics("temptation (OUT NOW ON SPOTIFY)", "gorgon", "", 133_000.0).await;

        if result.found {
            let title = result.title.clone().unwrap_or_default().to_lowercase();
            let artist = result.artist.clone().unwrap_or_default().to_lowercase();
            assert!(
                !title.contains("sweet temptation")
                    && !artist.contains("gorgon city")
                    && !title.contains("my girl")
                    && !artist.contains("temptations"),
                "принят чужой текст: {title:?} — {artist:?}"
            );
        }

        eprintln!("итог: found={} {:?}", result.found, result.artist);
    }
}
