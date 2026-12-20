import assert from "node:assert/strict";
import test from "node:test";
import { dbtDateTimeArithmetic, dbtFormatDateFilter, dbtJinjaModules, DbtDateTime, DbtTuple } from "../dist/compiler/jinja-modules.js";

const { datetime: dt, pytz, re, itertools: it } = dbtJinjaModules;
const rows = (iterator) => Array.from(iterator, (row) => Array.from(row));

test("names fixed-offset datetimes without a timezone name", () => {
  const instant = new Date("2024-01-01T00:00:00Z");
  assert.equal(new DbtDateTime(instant, undefined, 0).tzinfo.name, "UTC");
  const halfHour = new DbtDateTime(instant, undefined, 330);
  assert.equal(halfHour.tzinfo.name, "UTC+05:30");
  assert.equal(halfHour.isoformat(), "2024-01-01T05:30:00+05:30");
});

test("constructs and formats dates, times, and durations", () => {
  const date = dt.date.fromisoformat("2024-02-29");
  assert.equal(date.isoformat(), "2024-02-29");
  assert.equal(date.strftime("%Y/%m/%d"), "2024/02/29");
  assert.equal(String(dbtDateTimeArithmetic(date, "+", dt.timedelta({ days: 1 }))), "2024-03-01");
  assert.equal(String(dbtDateTimeArithmetic(date, "-", dt.timedelta({ days: 1 }))), "2024-02-28");
  assert.equal(dt.time(13, 4, 5, 120000).isoformat(), "13:04:05.120000");
  assert.equal(dt.time().isoformat(), "00:00:00");
  const delta = dt.timedelta({ weeks: 1, days: -8, seconds: 2, microseconds: 500 });
  assert.equal(delta.days, -1);
  assert.equal(delta.seconds, 2);
  assert.equal(delta.microseconds, 500);
  assert.equal(delta.total_seconds(), -86397.9995);
  assert.throws(() => dt.date.fromisoformat("2024-02-30"), TypeError);
  assert.throws(() => dt.date.fromisoformat("bad"), TypeError);
  assert.throws(() => dbtDateTimeArithmetic(date, "*", delta), TypeError);
});

test("handles timezone conversion, replacement, and datetime formats", () => {
  const offset = dt.timezone(dt.timedelta({ hours: 5, minutes: 30 }), "fixed-offset");
  const instant = dt.datetime.fromisoformat("2024-02-29T12:34:56.123+05:30");
  assert.equal(instant.isoformat(), "2024-02-29T12:34:56.123+05:30");
  assert.equal(instant.astimezone(dt.UTC).isoformat("T", "seconds"), "2024-02-29T07:04:56+00:00");
  assert.equal(instant.utcoffset().total_seconds(), 19800);
  assert.equal(instant.date().isoformat(), "2024-02-29");
  assert.equal(instant.time().isoformat(), "12:34:56.123000");
  assert.equal(instant.isoweekday(), 4);
  assert.equal(instant.replace({ day: 28, microsecond: 900000, tzinfo: null }).isoformat(), "2024-02-28T12:34:56.900");
  assert.equal(offset.localize(dt.datetime(2024, 2, 29, 12)).isoformat(), "2024-02-29T12:00:00+05:30");
  assert.equal(pytz.timezone("America/New_York").normalize(instant).isoformat(), "2024-02-29T02:04:56.123-05:00");
  assert.equal(dt.datetime.strptime("2024-02-29 13:05", "%Y-%m-%d %H:%M").strftime("%Y-%m-%d %H:%M"), "2024-02-29 13:05");
  assert.equal(String(dbtDateTimeArithmetic(instant, "+", dt.timedelta({ minutes: 1 }))), "2024-02-29 12:35:56.123+05:30");
  assert.throws(() => instant.replace({ tzinfo: "UTC" }), TypeError);
  assert.throws(() => dt.timezone("UTC"), TypeError);
  assert.throws(() => offset.localize("2024"), TypeError);
  assert.throws(() => dt.datetime.fromisoformat("invalid"), TypeError);
});

test("formats dbt date filters for timestamps, dates, and sequences", () => {
  assert.equal(dbtFormatDateFilter("2024-02-29T12:34:56Z", "datetimeformat", "iso", "UTC"), "2024-02-29T12:34:56+00:00");
  assert.equal(dbtFormatDateFilter("2024-02-29T12:34:56z", "datetimeformat", "iso", "UTC"), "2024-02-29T12:34:56+00:00");
  assert.equal(dbtFormatDateFilter("2024-02-29", "dateformat", "long", "UTC"), "February 29 2024");
  assert.equal(dbtFormatDateFilter([2024, 60], "dateformat", "[year]-[ordinal]-[week_number]", "UTC"), "2024-060-09");
  assert.equal(
    dbtFormatDateFilter([2024, 60, 13, 2, 3, 123000000], "timeformat", "[hour repr:12]:[minute] [period case:lower].[subsecond digits:3]", "UTC"),
    "01:02 pm.123",
  );
  assert.equal(dbtFormatDateFilter(0, "datetimeformat", "unix", "UTC"), "0");
  assert.equal(dbtFormatDateFilter("2024-02-29T12:34:56+05:30", "datetimeformat", "iso", "original"), "2024-02-29T12:34:56+05:30");
  assert.throws(() => dbtFormatDateFilter("2024-02-29", "timeformat", "short", "UTC"), TypeError);
  assert.throws(() => dbtFormatDateFilter([2024, 0], "dateformat", "short", "UTC"), TypeError);
  assert.throws(() => dbtFormatDateFilter(0, "dateformat", "[unknown]", "UTC"), TypeError);
  assert.throws(() => dbtFormatDateFilter({}, "dateformat", "short", "UTC"), TypeError);
});

test("supports regex matches, groups, flags, replacement and iteration", () => {
  const pattern = re.compile("(?P<word>[a-z]+)-(\\d+)", re.IGNORECASE);
  const match = pattern.search("!Abc-12!");
  assert.deepEqual(match.group("word", 2), ["Abc", "12"]);
  assert.deepEqual({ ...match.groupdict() }, { word: "Abc" });
  assert.deepEqual(match.span(), [1, 7]);
  assert.deepEqual(match.span("word"), [1, 4]);
  assert.deepEqual(match.groups(), ["Abc", "12"]);
  assert.equal(pattern.match("!Abc-12"), null);
  assert.equal(pattern.fullmatch("Abc-12!"), null);
  assert.equal(pattern.fullmatch("Abc-12").group(), "Abc-12");
  assert.deepEqual(rows(pattern.findall("a-1 B-2")), [
    ["a", "1"],
    ["B", "2"],
  ]);
  assert.deepEqual(
    Array.from(pattern.finditer("a-1 B-2"), (m) => m.group()),
    ["a-1", "B-2"],
  );
  assert.equal(re.sub("(a)", "\\1!", "aaa", 2), "a!a!a");
  assert.equal(re.sub("(a)", "\\g<1>!", "aa"), "a!a!");
  assert.deepEqual(re.split(",", "a,b,c", 1), ["a", "b"]);
  assert.equal(re.escape("a.b"), "a\\.b");
  assert.equal(re.search("a . b # comment", "axb", re.VERBOSE).group(), "axb");
});

test("iterates combinations, products, and permutations", () => {
  assert.deepEqual(rows(it.product("ab", [1, 2])), [
    ["a", 1],
    ["a", 2],
    ["b", 1],
    ["b", 2],
  ]);
  assert.deepEqual(rows(it.product("ab", { repeat: 2 })), [
    ["a", "a"],
    ["a", "b"],
    ["b", "a"],
    ["b", "b"],
  ]);
  assert.deepEqual(rows(it.permutations("abc", 2)), [
    ["a", "b"],
    ["a", "c"],
    ["b", "a"],
    ["b", "c"],
    ["c", "a"],
    ["c", "b"],
  ]);
  assert.deepEqual(rows(it.combinations("abc", 2)), [
    ["a", "b"],
    ["a", "c"],
    ["b", "c"],
  ]);
  assert.deepEqual(rows(it.combinations_with_replacement("ab", 2)), [
    ["a", "a"],
    ["a", "b"],
    ["b", "b"],
  ]);
  assert.deepEqual(rows(it.combinations("a", 3)), []);
  assert.equal(String(new DbtTuple(["a", null, true])), "('a', None, True)");
});

test("handles lazy iterators, slicing, accumulation, and independent copies", () => {
  assert.deepEqual([...it.islice(it.count(2, 3), 1, 5, 2)], [5, 11]);
  assert.deepEqual([...it.islice(it.cycle("ab"), 5)], ["a", "b", "a", "b", "a"]);
  assert.deepEqual([...it.repeat("x", 3)], ["x", "x", "x"]);
  assert.deepEqual([...it.chain.from_iterable(["ab", [1]])], ["a", "b", 1]);
  assert.deepEqual([...it.chain([1], [2, 3])], [1, 2, 3]);
  assert.deepEqual([...it.compress("abcd", [1, 0, 1])], ["a", "c"]);
  assert.deepEqual([...it.accumulate([1, 2, 3])], [1, 3, 6]);
  assert.deepEqual([...it.accumulate([1, 2], (a, b) => a * b, 2)], [2, 2, 4]);
  assert.deepEqual(
    [
      ...it.starmap(
        (a, b) => a + b,
        [
          [1, 2],
          [3, 4],
        ],
      ),
    ],
    [3, 7],
  );
  assert.deepEqual(rows(it.zip_longest([1], [2, 3], { fillvalue: 0 })), [
    [1, 2],
    [0, 3],
  ]);
  const [a, b] = it.tee([1, 2, 3]);
  assert.equal(a.next().value, 1);
  assert.deepEqual([...b], [1, 2, 3]);
  assert.deepEqual([...a], [2, 3]);
  assert.throws(() => [...it.islice([1], 0, 1, 0)], RangeError);
  assert.throws(() => [...it.accumulate([1], "bad")], TypeError);
});

test("localizes wall times across daylight saving changes", () => {
  const localZone = pytz.timezone("Europe/London");
  const winter = localZone.localize(dt.datetime(2024, 1, 15, 12));
  const summer = localZone.localize(dt.datetime(2024, 7, 15, 12));
  assert.equal(winter.isoformat(), "2024-01-15T12:00:00+00:00");
  assert.equal(summer.isoformat(), "2024-07-15T12:00:00+01:00");
  assert.equal(summer.astimezone(dt.UTC).isoformat(), "2024-07-15T11:00:00+00:00");
  assert.equal(localZone.utcoffset(summer).total_seconds(), 3600);
  assert.equal(localZone.utcoffset(null).total_seconds(), 0);
  assert.equal(summer.strftime("%Y-%m-%d %H:%M %z %Z %%"), "2024-07-15 12:00 +0100 Europe/London %");
  assert.equal(summer.replace({ month: 1 }).isoformat(), "2024-01-15T12:00:00+00:00");
  assert.throws(() => localZone.normalize("invalid"), TypeError);
  assert.throws(() => dt.date(2024, 13, 1), TypeError);
});

test("formats date components and validates sequence inputs", () => {
  const value = "2024-02-29T13:04:05.123+05:30";
  assert.equal(
    dbtFormatDateFilter(
      value,
      "datetimeformat",
      "[year repr:last_two] [month repr:short] [weekday repr:short] [hour repr:12] [period case:lower] [offset_hour sign:mandatory]:[offset_minute]",
      "original",
    ),
    "24 Feb Thu 01 pm +05:30",
  );
  assert.equal(dbtFormatDateFilter(value, "datetimeformat", "[[[ordinal padding:none]]] [week_number] [subsecond digits:2]", "original"), "[60] 09 12");
  assert.equal(dbtFormatDateFilter([2024, 60, 13, 4, 5, 123000000], "datetimeformat", "iso", "UTC"), "2024-02-29T13:04:05+00:00");
  for (const invalid of [[2024, 0], [2024, 60, 24, 0, 0, 0], [2024, 60, 1], [2024, 1.5], Infinity]) {
    assert.throws(() => dbtFormatDateFilter(invalid, "datetimeformat", "iso", "UTC"), TypeError);
  }
  assert.throws(() => dbtFormatDateFilter(value, "datetimeformat", "[year", "UTC"), TypeError);
});

test("handles iterator boundaries and optional regex groups", () => {
  assert.deepEqual(rows(it.product("ab", { repeat: 0 })), [[]]);
  assert.deepEqual(rows(it.permutations("ab", 0)), [[]]);
  assert.deepEqual(rows(it.combinations_with_replacement("", 2)), []);
  assert.deepEqual([...it.accumulate([])], []);
  assert.deepEqual([...it.accumulate(["a", "b", "c"])], ["a", "ab", "abc"]);
  assert.deepEqual([...it.islice([1, 2, 3], 2, null)], [3]);
  const match = re.search("(a)(b)?", "a");
  assert.deepEqual(match.groups("missing"), ["a", "missing"]);
  assert.deepEqual(match.span(1), [0, 1]);
  assert.equal(re.sub("a", "x", "aaa", 1), "xaa");
});

test("exposes date constructors, numeric values, and regular expression entry points", () => {
  assert.match(dt.datetime.now().isoformat(), /^\d{4}-\d{2}-\d{2}T/);
  const utc = dt.datetime.fromtimestamp(0, dt.UTC);
  assert.match(dt.datetime.fromtimestamp(0).isoformat(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(utc.isoformat(), "1970-01-01T00:00:00+00:00");
  assert.equal(Number(utc), 0);
  assert.equal(JSON.stringify(utc), '"1970-01-01T00:00:00.000Z"');
  assert.equal(Number(dt.date(1970, 1, 2)), 86400000);
  assert.equal(Number(dt.time(1, 2, 3, 4000)), 3723004);
  assert.equal(String(dt.timedelta({ seconds: 2 })), "2 seconds");
  assert.equal(Number(dt.timedelta({ seconds: 2 })), 2000);
  assert.match(dt.datetime.now(dt.UTC).isoformat(), /\+00:00$/);
  assert.match(dt.datetime.utcnow().isoformat(), /\+00:00$/);
  assert.match(dt.datetime.today().isoformat(), /^\d{4}-\d{2}-\d{2}T/);
  assert.match(dt.date.today().isoformat(), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dt.date.fromtimestamp(0).year, new Date(0).getFullYear());
  assert.equal(dt.datetime.strptime("68-060 01:02 PM", "%y-%j %I:%M %p").strftime("%Y-%m-%d %H:%M"), "2068-02-29 13:02");
  assert.equal(dt.datetime.strptime("69-01-02", "%y-%m-%d").strftime("%Y"), "1969");
  assert.throws(() => dt.datetime.strptime("2025", "%Q"), TypeError);
  assert.throws(() => dt.datetime.strptime("wrong", "%Y"), TypeError);
  assert.equal(re.match("a+", "aab").group(), "aa");
  assert.deepEqual(
    [...re.finditer("[a-z]", "a1b")].map((match) => match.group()),
    ["a", "b"],
  );
  assert.equal(typeof re.compile("a").toString(), "string");
});

test("formats date components, offsets and time zones across input types", () => {
  const instant = dt.datetime.fromisoformat("2024-12-31T23:05:06.120-04:30");
  assert.equal(instant.tzinfo.name, "UTC-04:30");
  assert.equal(instant.tzname(), "UTC-04:30");
  assert.equal(instant.strftime("%j %w %u %f %z %Z %%"), "366 2 2 120000 -0430 -0430 %");
  assert.equal(instant.astimezone(pytz.utc).strftime("%a %B %b"), "Wed January Jan");
  assert.equal(instant.replace({ tzinfo: dt.UTC }).isoformat(), "2024-12-31T23:05:06.120+00:00");
  assert.equal(dt.datetime.strptime("24 060 01:05 PM", "%y %j %I:%M %p").strftime("%Y-%m-%d %H:%M"), "2024-02-29 13:05");
  assert.equal(dt.date.fromtimestamp(0).strftime("%Y"), new Date(0).getFullYear().toString());
  assert.equal(dbtFormatDateFilter(new Date("2024-01-01T00:00:00Z"), "datetimeformat", "iso", "America/New_York"), "2023-12-31T19:00:00-05:00");
  assert.equal(
    dbtFormatDateFilter("2024-01-01T12:00:00", "datetimeformat", "[weekday repr:numeric one_indexed:false] [month repr:long] [subsecond digits:3+]", "UTC"),
    "0 January 0",
  );
  assert.equal(dbtFormatDateFilter(0n, "timeformat", "unix", "UTC"), "0");
  assert.equal(dbtFormatDateFilter(dt.date(2024, 2, 29), "dateformat", "full", "UTC"), "Thursday, February 29 2024");
  for (const value of [new Date(NaN), "not a date", [2023, 366], [2024, 60, 0, 0, 0, 1_000_000_000]]) {
    assert.throws(() => dbtFormatDateFilter(value, "datetimeformat", "iso", "UTC"), TypeError);
  }
  assert.throws(() => dt.datetime.strptime("2024", "%Q"), TypeError);
  assert.throws(() => dt.datetime.strptime("bad", "%Y"), TypeError);
  assert.throws(() => dt.timezone(dt.timedelta({ hours: 24 })), TypeError);
});

test("accumulates native values and validates iterator arguments", () => {
  assert.deepEqual([...it.accumulate([[1], [2], [3]])], [[1], [1, 2], [1, 2, 3]]);
  assert.deepEqual([...it.accumulate([1n, 2n, 3n])], [1n, 3n, 6n]);
  assert.deepEqual([...it.accumulate([true, false, true])], [true, 1, 2]);
  const delta = dt.timedelta({ days: 1 });
  assert.deepEqual(
    [...it.accumulate([delta, delta])].map((entry) => entry.total_seconds()),
    [86400, 172800],
  );
  assert.deepEqual([...it.accumulate([dt.date(2024, 1, 1), delta])].map(String), ["2024-01-01", "2024-01-02"]);
  assert.throws(() => [...it.accumulate([{}, {}])], TypeError);
  assert.throws(() => [...it.islice([1], -1)], RangeError);
  assert.throws(() => [...it.islice([1], 1.5)], TypeError);
  assert.throws(() => it.tee([1], -1), RangeError);
  assert.throws(() => [...it.starmap(null, [])], TypeError);
});

test("supports regex flags and named backreferences", () => {
  const pattern = re.compile("(?P<word>[a-z]+)\\s+(?P=word)", "i");
  const match = pattern.search("one one");
  assert.equal(match.group("word"), "one");
  assert.equal(match.start(), 0);
  assert.equal(match.end(), 7);
  assert.equal(re.search("^b", "a\nb", re.MULTILINE).group(), "b");
  assert.equal(re.fullmatch("a.b", "a\nb", re.DOTALL).group(), "a\nb");
  assert.deepEqual(re.findall("[a-z]+", "a 12 bc"), ["a", "bc"]);
  assert.equal(re.sub("(a)", "\\1!", "aaa"), "a!a!a!");
  assert.deepEqual(re.split(",", "a,b,c"), ["a", "b", "c"]);
});

test("formats naive datetimes and fixed timezone offset components", () => {
  const naive = dt.datetime(2024, 2, 29, 12, 30, 5);
  assert.equal(dbtFormatDateFilter(naive, "datetimeformat", "iso", "UTC"), "2024-02-29T12:30:05+00:00");
  assert.equal(dbtFormatDateFilter(naive, "datetimeformat", "iso", "original"), "2024-02-29T12:30:05+00:00");
  assert.equal(naive.tzname(), Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(naive.utcoffset().total_seconds(), 0 - new Date(2024, 1, 29, 12, 30, 5).getTimezoneOffset() * 60);
  assert.equal(dt.timezone(dt.timedelta({ minutes: 0 })).name, "UTC");
  const offset = dt.datetime.fromisoformat("2024-02-29T12:30:05-04:30");
  assert.equal(dbtFormatDateFilter(offset, "datetimeformat", "[offset_hour sign:mandatory]:[offset_minute]:[offset_second]", "original"), "-04:30:00");
  assert.equal(String(new DbtTuple([true, false, null, "a'b"])), "(True, False, None, 'a\\'b')");
  assert.equal(String(new DbtTuple(["only"])), "('only',)");
});

test("renders time, timezone and regex values as strings", () => {
  assert.equal(String(dt.time(12, 3, 4, 500)), "12:03:04.000500");
  assert.equal(String(dt.UTC), "UTC");
  assert.equal(String(pytz.timezone("Europe/London")), "Europe/London");
  const pattern = re.compile("[a-z]+");
  assert.equal(String(pattern), 're.compile("[a-z]+")');
  assert.equal(String(pattern.search("123abc")), "abc");
});

test("handles iterable boundaries", () => {
  assert.deepEqual([...it.chain.from_iterable([{ a: 1, b: 2 }, "cd"])], ["a", "b", "c", "d"]);
  assert.deepEqual([...it.islice([1, 2, 3], 1n, 3n)], [2, 3]);
  assert.throws(() => [...it.islice([1], -1n)], RangeError);
  assert.throws(() => [...it.islice([1], BigInt(Number.MAX_SAFE_INTEGER) + 1n)], RangeError);
  assert.throws(() => [...it.chain(3)], TypeError);
  assert.throws(() => it.product(3), TypeError);
});

test("ignores comment newlines in verbose regular expressions", () => {
  assert.equal(re.search("a # comment\n b", "ab", re.VERBOSE)?.group(), "ab");
});

test("handles lazy iterator defaults, mappings and date accumulation", () => {
  assert.deepEqual([...it.islice(it.count(3, 2), 3)], [3, 5, 7]);
  assert.deepEqual([...it.islice(it.repeat("x"), 2)], ["x", "x"]);
  assert.deepEqual([...it.chain(new Set(["a", "b"]), { first: 1, second: 2 })], ["a", "b", "first", "second"]);
  assert.deepEqual(rows(it.permutations("ab")), [
    ["a", "b"],
    ["b", "a"],
  ]);
  assert.deepEqual(rows(it.zip_longest([1], [2, 3])), [
    [1, 2],
    [null, 3],
  ]);
  const day = dt.timedelta({ days: 1 });
  assert.deepEqual([...it.accumulate([dt.date(2024, 2, 28), day, day])].map(String), ["2024-02-28", "2024-02-29", "2024-03-01"]);
  const reversed = [...it.accumulate([day, dt.date(2024, 2, 28)])];
  assert.equal(reversed[0].total_seconds(), 86400);
  assert.equal(String(reversed[1]), "2024-02-29");
  assert.deepEqual(
    [...it.accumulate([day, day])].map((value) => value.total_seconds()),
    [86400, 172800],
  );
  assert.deepEqual([...it.accumulate([[1], [2]])], [[1], [1, 2]]);
  for (const args of [[], [0, 1, 1, 1], [0, 2, 0], [false, true, true]]) {
    if (args.length === 3 && args[2] === true) assert.deepEqual([...it.islice([1, 2], ...args)], [1]);
    else assert.throws(() => [...it.islice([1], ...args)]);
  }
});

test("formats constructed datetimes and timezone defaults", () => {
  const fixedOffset = dt.timezone(dt.timedelta({ hours: 5, minutes: 30 }));
  const instant = dt.datetime(2024, 2, 29, 12, 30, 5, 120000, fixedOffset);
  assert.equal(instant.isoformat(), "2024-02-29T12:30:05.120+05:30");
  assert.equal(String(instant), "2024-02-29 12:30:05.120+05:30");
  assert.equal(String(dt.datetime(2024, 2, 29, 12)), "2024-02-29 12:00:00");
  assert.equal(dt.datetime.fromtimestamp(0, fixedOffset).isoformat(), "1970-01-01T05:30:00+05:30");
  assert.equal(Number(instant.astimezone()), Number(instant));
  assert.throws(() => dt.datetime(2024, 2, "invalid"), TypeError);
  assert.throws(() => dt.timezone(dt.timedelta({ seconds: 1 })), TypeError);
});

test("preserves years before 100 in datetime construction, formatting and arithmetic", () => {
  const leapDay = dt.datetime.fromisoformat("0004-02-29T12:30:00Z");
  assert.equal(leapDay.isoformat(), "0004-02-29T12:30:00+00:00");
  assert.equal(leapDay.strftime("%Y-%m-%d %j %u"), "0004-02-29 060 7");
  assert.equal(leapDay.isoweekday(), 7);
  assert.equal(dt.datetime.strptime("0004 060", "%Y %j").date().isoformat(), "0004-02-29");
  assert.equal(dt.datetime.strptime("2023 366", "%Y %j").date().isoformat(), "2024-01-01");
  assert.equal(dt.date(4, 2, 28).strftime("%Y-%m-%d %j %u"), "0004-02-28 059 6");
  assert.equal(String(dbtDateTimeArithmetic(dt.date(4, 2, 28), "+", dt.timedelta({ days: 1 }))), "0004-02-29");
  assert.equal(dbtFormatDateFilter(leapDay, "dateformat", "[year]-[ordinal]-[week_number]", "UTC"), "0004-060-09");
  assert.equal(
    dt
      .timezone(dt.timedelta({ hours: 2 }))
      .localize(dt.datetime(4, 2, 29, 12))
      .isoformat(),
    "0004-02-29T12:00:00+02:00",
  );
});

test("covers regex capture fallbacks, iterable inputs, and timezone defaults", () => {
  const match = re.search("(?<present>a)(?<optional>b)?", "a");
  assert.equal(match.start("optional"), 0);
  assert.equal(match.end("optional"), 0);
  assert.equal(match.start(99), 0);
  assert.equal(match.end(99), 0);
  assert.deepEqual(re.compile("a").findall("a ba"), ["a", "a"]);
  assert.deepEqual(re.compile("(\\d+)").findall("id 12 and 3"), ["12", "3"]);
  assert.equal(re.sub("a", "x", "aba"), "xbx");
  assert.deepEqual(re.search("(value)", "value").groupdict(), {});
  assert.deepEqual(re.split(",", "a,b,c"), ["a", "b", "c"]);

  assert.deepEqual(rows(it.product(new Set(["a", "b"]), [1, 2])), [
    ["a", 1],
    ["a", 2],
    ["b", 1],
    ["b", 2],
  ]);
  assert.deepEqual(rows(it.permutations({ first: 1, second: 2 }, 1)), [["first"], ["second"]]);
  assert.deepEqual([...it.tee([1, 2], 0)], []);
  assert.throws(() => it.tee([1], -1), RangeError);
  assert.throws(() => it.tee([1], 1.5), TypeError);

  const fixed = dt.timezone(dt.timedelta({ hours: 2 }), 7);
  assert.equal(fixed.name, "UTC+02:00");
  assert.equal(dt.datetime(2024, 1, 1).tzinfo, null);
  assert.equal(dt.datetime(2024, 1, 1, 0, 0, 0, 0, fixed).tzinfo.name, "UTC+02:00");
  assert.equal(dt.datetime.fromtimestamp(0, fixed).isoformat(), "1970-01-01T02:00:00+02:00");
});

test("formats date components with explicit padding and literal percent signs", () => {
  const value = "2024-02-09T03:04:05Z";
  assert.equal(
    dbtFormatDateFilter(value, "datetimeformat", "[day padding:space] [month repr:long] [weekday repr:short] [offset_second]", "original"),
    " 9 February Fri 00",
  );
  assert.equal(dbtFormatDateFilter(value, "datetimeformat", "[weekday repr:numerical one_indexed:false] [subsecond digits:3+]", "original"), "4 0");
  assert.throws(() => dbtFormatDateFilter(value, "datetimeformat", "[ ]", "original"), /Invalid datetime format component/);
  assert.equal(dt.datetime.strptime("2024%02%09", "%Y%%%m%%%d").strftime("%Y-%m-%d"), "2024-02-09");
});

test("validates each datetime component and its boundaries", () => {
  const valid = [2024, 2, 29, 12, 30, 30, 0];
  for (let index = 0; index < 6; index += 1) {
    const parts = [...valid];
    parts[index] = 1.5;
    assert.throws(() => dt.datetime(...parts), /must be integers/, `component ${index}`);
  }
  for (const [index, value] of [
    [0, 0],
    [0, 10000],
    [1, 0],
    [1, 13],
    [2, 0],
    [2, 30],
    [3, -1],
    [3, 24],
    [4, -1],
    [4, 60],
    [5, -1],
    [5, 60],
    [6, -1000],
    [6, 1000000],
  ]) {
    const parts = [...valid];
    parts[index] = value;
    assert.throws(() => dt.datetime(...parts), index === 0 ? /must be integers/ : /out of range/, `component ${index} = ${value}`);
  }
  assert.equal(dt.datetime(...valid).isoformat(), "2024-02-29T12:30:30");
});
