'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Only extract the extension filtering path. Calling runningApps() or a
// whole-system profiler would inspect the user's real processes.
function filterSource(source, candidate) {
  const code = source('native/crate-helper/WatchOps.swift');
  function between(start, end) {
    const from = code.indexOf(start);
    const to = code.indexOf(end, from);
    if (from < 0 || to <= from) throw new Error('WatchOps filter boundaries changed');
    return code.slice(from, to);
  }
  const helper = candidate
    ? between('private static func asciiLower', 'private static func mayMatchKeyword') +
      between('private static func mayMatchExtension', 'static func runningApps')
    : '';
  const body = between(candidate ? 'let suffixes = extensions.' : 'func recordIfMatching(',
    'for pid in pids {');
  return `
  enum ${candidate ? 'After' : 'Before'} {
    ${helper}
    static func filter(_ inputs: [[CChar]], _ extensions: Set<String>) -> [String] {
      var results: [[String: Any]] = []
      let allowedPrefixes: [String] = [], excludedSubstrings: [String] = []
      var seen = Set<String>()
      ${body}
      for input in inputs {
        input.withUnsafeBufferPointer { buf in
          recordIfMatching(pid: 222, ${candidate ? 'path: buf.baseAddress!' : 'filePath: String(cString: buf.baseAddress!)'}, seenForPid: &seen)
        }
      }
      return results.map { $0["path"] as! String }
    }
  }`;
}

function swiftProgram(sources, rates, runs) {
  return `
  import Darwin
  import Foundation
  ${filterSource(sources.before, false)}
  ${filterSource(sources.after, true)}

  let extensions: Set<String> = [".png", ".jpg", ".psd", ".ai", ".indd", ".heic", ".pdf", ".svg", ".key", ".pptx"]
  let expected = (0..<64).map { "/synthetic/asset-" + String($0) + ".PNG" } +
    ["/synthetic/café.jpg", "/synthetic/brand.v2.PSD", "/synthetic/資料.HEIC"]
  let misses = (0..<956).map { "/synthetic/cache-" + String($0) + ".bin" }
  let inputs = (misses + expected + [expected[0]]).map { Array($0.utf8CString) }
  func cpu() -> Double { Double(clock()) / Double(CLOCKS_PER_SEC) * 1000.0 }
  func wall() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }
  func run(_ rate: Double, _ filter: ([[CChar]], Set<String>) -> [String]) -> [String: Double] {
    let begin = wall(), c = cpu()
    var waited = 0.0
    for _ in 0..<10 {
      precondition(filter(inputs, extensions) == expected, "Incorrect file filter")
      let now = wall()
      let delay = rate * (cpu() - c) - (now - begin)
      if rate > 1 && delay > 0 {
        Thread.sleep(forTimeInterval: delay / 1000.0)
        waited += wall() - now
      }
    }
    return ["cpuMs": cpu() - c, "wallMs": wall() - begin, "pacedWaitMs": waited,
      "entries": Double(inputs.count), "matches": Double(expected.count)]
  }
  var rows: [[[String: [String: Double]]]] = []
  let rates: [Double] = ${JSON.stringify(rates)}
  for rate in rates {
    _ = run(rate, After.filter)
    _ = run(rate, Before.filter)
    var samples: [[String: [String: Double]]] = []
    for i in 0..<${runs} {
      var pair: [String: [String: Double]] = [:]
      for key in i % 2 == 0 ? ["before", "after"] : ["after", "before"] {
        pair[key] = run(rate, key == "before" ? Before.filter : After.filter)
      }
      samples.append(pair)
    }
    rows.append(samples)
  }
  let data = try JSONSerialization.data(withJSONObject: rows)
  print(String(decoding: data, as: UTF8.self))
  `;
}

function runSwift(sources, rates, runs, root) {
  const result = spawnSync('/usr/bin/xcrun', ['swift', '-O', '-module-cache-path', path.join(root, 'modules'), '-'], {
    cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root },
    input: swiftProgram(sources, rates, runs),
  });
  if (result.status !== 0) {
    // Keep absolute SDK/cache paths and any crash dumps out of the result.
    const kind = result.error?.code || (result.stderr?.includes('Incorrect file filter') ? 'parity' : 'toolchain');
    throw new Error('Swift replay failed (' + kind + '). Check the local Swift toolchain and filter parity.');
  }
  const rows = JSON.parse(result.stdout);
  if (rows.length !== rates.length || rows.some(group => group.length !== runs ||
      group.some(pair => ['before', 'after'].some(key =>
        pair[key]?.entries !== 1024 || pair[key].matches !== 67)))) throw new Error('Incomplete Swift results');
  return rows;
}

module.exports = { filterSource, runSwift };
