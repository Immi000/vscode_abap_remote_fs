const mockSettings: Record<string, { globalValue?: unknown; workspaceValue?: unknown }> = {}

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      inspect: vi.fn((key: string) => mockSettings[key])
    }))
  }
}))
vi.mock("./funMessenger", () => ({
  funWindow: { showWarningMessage: vi.fn() }
}))
vi.mock("../adt/conections", () => ({
  getOrCreateRoot: vi.fn(),
  // the connection is not open yet
  getRoot: vi.fn(() => {
    throw new Error("not connected")
  })
}))
vi.mock("../adt/AdtTransports", () => ({ selectTransport: vi.fn() }))
vi.mock("abapfs", () => ({
  isAbapStat: (x: any) => !!x?.object,
  isAbapFile: (x: any) => !!x?.object
}))
vi.mock("../lib", () => ({
  log: Object.assign(vi.fn(), { warn: vi.fn(), debug: vi.fn() })
}))
vi.mock("abap-adt-api", () => ({
  isGroupType: (t: string) => t === "FUGR/FF" || t === "FUGR/I",
  objectPath: (type: string, name: string) => `/sap/bc/adt/${type}/${name}`.toLowerCase()
}))

import {
  assertSaveNotBlocked,
  assertTextElementsAllowed,
  assertWriteAllowed,
  assertWriteAllowedAll,
  assertWriteNotBlocked,
  clearWritePolicyPackageCache,
  creationTarget,
  globToRegExp,
  packageFromPath,
  packageTarget,
  readWritePolicyConfig,
  targetFromAdtObject,
  targetFromObject,
  textElementsTarget,
  WritePolicyError,
  type WriteTarget
} from "./writePolicy"
import { funWindow } from "./funMessenger"
import { agentSource, runAsAgent } from "./agentContext"
import { getOrCreateRoot } from "../adt/conections"
import { log } from "../lib"
import type { Mock } from "vitest"

const showWarning = funWindow.showWarningMessage as Mock
const mockGetRoot = getOrCreateRoot as Mock

const setPolicy = (values: Record<string, unknown>) => {
  for (const key of Object.keys(mockSettings)) delete mockSettings[key]
  for (const [key, value] of Object.entries(values)) mockSettings[key] = { globalValue: value }
}

const target = (overrides: Partial<WriteTarget> = {}): WriteTarget => ({
  connectionId: "dev100",
  name: "ZCL_AI_TEST",
  type: "CLAS/OC",
  packageName: "Z_AI_SANDBOX",
  ...overrides
})

const sandboxRules = [
  { connections: ["dev*"], packages: ["$TMP", "Z_AI_SANDBOX*"] },
  {
    connections: ["dev*"],
    names: ["ZCL_AI_*"],
    types: ["CLAS/OC"],
    operations: ["write", "activate"]
  }
]

const step = (type: string, name: string) =>
  ({
    "adtcore:type": type,
    "adtcore:name": name,
    "adtcore:uri": "",
    "projectexplorer:category": ""
  }) as any

beforeEach(() => {
  vi.clearAllMocks()
  clearWritePolicyPackageCache()
  setPolicy({})
})

describe("configuration", () => {
  test("defaults to disabled allowlist/block", () => {
    expect(readWritePolicyConfig()).toEqual({
      enabled: false,
      mode: "allowlist",
      onViolation: "block",
      rules: []
    })
  })

  test("ignores workspace-level settings", async () => {
    mockSettings.enabled = { workspaceValue: true }
    mockSettings.rules = { workspaceValue: [] }
    expect(readWritePolicyConfig().enabled).toBe(false)
    await expect(assertWriteAllowed(target(), "write")).resolves.toBeUndefined()
  })

  test("workspace settings cannot weaken user settings", async () => {
    mockSettings.enabled = { globalValue: true, workspaceValue: false }
    mockSettings.mode = { globalValue: "allowlist", workspaceValue: "denylist" }
    mockSettings.rules = { globalValue: [], workspaceValue: [{}] }
    await expect(assertWriteAllowed(target(), "write")).rejects.toBeInstanceOf(WritePolicyError)
  })

  test("unknown mode/onViolation values fall back to the safe defaults", () => {
    setPolicy({ enabled: true, mode: "nonsense", onViolation: "yolo" })
    const config = readWritePolicyConfig()
    expect(config.mode).toBe("allowlist")
    expect(config.onViolation).toBe("block")
  })

  test("normalizes operation names and keeps unknown ones apart with a warning", () => {
    setPolicy({ enabled: true, rules: [{ operations: ["Write", "activation"] }] })
    readWritePolicyConfig()
    expect(readWritePolicyConfig().rules[0]).toEqual({
      operations: ["write"],
      invalidOperations: ["activation"]
    })
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('"activation"'))
  })
})

describe("unknown operation names", () => {
  const rule = { packages: ["Z_AI_SANDBOX"], operations: ["bogus"] }

  test("never allow in allowlist mode", async () => {
    setPolicy({ enabled: true, rules: [rule] })
    await expect(assertWriteAllowed(target(), "activate")).rejects.toThrow(WritePolicyError)
  })

  test("always block in denylist mode", async () => {
    setPolicy({ enabled: true, mode: "denylist", rules: [rule] })
    await expect(assertWriteAllowed(target(), "write")).rejects.toThrow(WritePolicyError)
  })
})

describe("glob matching", () => {
  test.each([
    ["Z_AI_*", "z_ai_sandbox", true],
    ["Z_AI_?", "Z_AI_1", true],
    ["Z_AI_?", "Z_AI_12", false],
    ["$TMP", "$tmp", true],
    ["$TMP", "$TMPX", false],
    ["/UI5/*", "/ui5/cl_x", true],
    ["ZCL.X", "ZCLAX", false],
    ["*", "", true]
  ])("%s ~ %s = %s", (pattern, value, expected) => {
    expect(globToRegExp(pattern).test(value)).toBe(expected)
  })
})

describe("allowlist", () => {
  beforeEach(() => setPolicy({ enabled: true, rules: sandboxRules }))

  test("does nothing when disabled", async () => {
    setPolicy({ enabled: false, rules: [] })
    await expect(assertWriteAllowed(target({ packageName: "ZPROD" }), "delete")).resolves.toBe(
      undefined
    )
  })

  test("allows objects matching a rule", async () => {
    await expect(assertWriteAllowed(target(), "delete")).resolves.toBeUndefined()
    await expect(assertWriteAllowed(target({ packageName: "$tmp" }), "create")).resolves.toBe(
      undefined
    )
  })

  test("blocks objects matching no rule with a clear message", async () => {
    const promise = assertWriteAllowed(target({ name: "ZCL_OTHER", packageName: "ZPROD" }), "write")
    await expect(promise).rejects.toBeInstanceOf(WritePolicyError)
    await expect(promise).rejects.toThrow(/write policy.*"write".*ZCL_OTHER.*ZPROD.*dev100/)
  })

  test("blocks other connections", async () => {
    await expect(assertWriteAllowed(target({ connectionId: "prd100" }), "write")).rejects.toThrow(
      WritePolicyError
    )
  })

  test("respects the operations filter", async () => {
    const outsidePackage = target({ packageName: "ZPROD" })
    await expect(assertWriteAllowed(outsidePackage, "write")).resolves.toBeUndefined()
    await expect(assertWriteAllowed(outsidePackage, "activate")).resolves.toBeUndefined()
    await expect(assertWriteAllowed(outsidePackage, "delete")).rejects.toThrow(WritePolicyError)
    await expect(assertWriteAllowed(outsidePackage, "textElements")).rejects.toThrow(
      WritePolicyError
    )
  })

  test("unknown package never matches package rules", async () => {
    await expect(
      assertWriteAllowed(target({ name: "ZOTHER", packageName: undefined }), "write")
    ).rejects.toThrow(WritePolicyError)
  })

  test("reports all denied targets at once", async () => {
    const denied = [
      target({ name: "ZA", packageName: "X" }),
      target({ name: "ZB", packageName: "Y" })
    ]
    await expect(assertWriteAllowedAll([target(), ...denied], "delete")).rejects.toMatchObject({
      targets: denied
    })
  })

  test("logs denials with source", async () => {
    await expect(
      assertWriteAllowed(target({ name: "ZX", packageName: "ZPROD" }), "delete")
    ).rejects.toThrow()
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/denied.*op=delete.*name=ZX.*source=other/)
    )
  })
})

describe("text elements", () => {
  const onlyText = { packages: ["ZTEXT"], operations: ["textElements"] }
  const textAndActivate = { packages: ["ZBOTH"], operations: ["textElements", "activate"] }
  beforeEach(() => setPolicy({ enabled: true, rules: [onlyText, textAndActivate] }))

  test("require the activate operation as well", async () => {
    const promise = assertTextElementsAllowed(target({ packageName: "ZTEXT" }))
    await expect(promise).rejects.toThrow(/operation "activate" is not permitted/)
    await expect(assertTextElementsAllowed(target({ packageName: "ZBOTH" }))).resolves.toBe(
      undefined
    )
  })

  test("report both operations and ask only once in confirm mode", async () => {
    setPolicy({ enabled: true, onViolation: "confirm", rules: [textAndActivate] })
    showWarning.mockResolvedValue("Allow once")
    await expect(assertTextElementsAllowed(target({ packageName: "ZPROD" }))).resolves.toBe(
      undefined
    )
    expect(showWarning).toHaveBeenCalledTimes(1)
    expect(showWarning).toHaveBeenCalledWith(
      expect.stringContaining('operation "textElements" and "activate"'),
      { modal: true },
      "Allow once"
    )
  })
})

describe("denylist", () => {
  beforeEach(() =>
    setPolicy({ enabled: true, mode: "denylist", rules: [{ packages: ["ZPROD*"] }] })
  )

  test("blocks objects matching a rule", async () => {
    await expect(
      assertWriteAllowed(target({ packageName: "ZPROD_CORE" }), "write")
    ).rejects.toThrow(/denylist/)
  })

  test("allows objects matching no rule", async () => {
    await expect(assertWriteAllowed(target(), "write")).resolves.toBeUndefined()
  })
})

describe("confirm mode", () => {
  const denied = target({ name: "ZX", packageName: "ZPROD" })
  beforeEach(() => setPolicy({ enabled: true, onViolation: "confirm", rules: sandboxRules }))

  test("allows once when the user confirms", async () => {
    showWarning.mockResolvedValue("Allow once")
    await expect(assertWriteAllowed(denied, "delete")).resolves.toBeUndefined()
    expect(showWarning).toHaveBeenCalledWith(expect.any(String), { modal: true }, "Allow once")
  })

  test("blocks when the dialog is dismissed", async () => {
    showWarning.mockResolvedValue(undefined)
    await expect(assertWriteAllowed(denied, "delete")).rejects.toThrow(WritePolicyError)
  })

  test.each(["mcp", "agent-chat", "heartbeat"] as const)(
    "%s calls never get the confirm override",
    async source => {
      showWarning.mockResolvedValue("Allow once")
      await expect(runAsAgent(source, () => assertWriteAllowed(denied, "delete"))).rejects.toThrow(
        WritePolicyError
      )
      expect(showWarning).not.toHaveBeenCalled()
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(`source=${source}`))
    }
  )

  test("the agent context survives async boundaries", async () => {
    const seen = await runAsAgent("mcp", async () => {
      await new Promise(resolve => setTimeout(resolve, 1))
      return agentSource()
    })
    expect(seen).toBe("mcp")
    expect(agentSource()).toBeUndefined()
  })

  test("the neverConfirm option blocks without asking", async () => {
    showWarning.mockResolvedValue("Allow once")
    await expect(assertWriteAllowed(denied, "delete", { neverConfirm: true })).rejects.toThrow()
    expect(showWarning).not.toHaveBeenCalled()
  })

  test("early check does not prompt outside agent calls", async () => {
    await expect(assertWriteNotBlocked(denied, "delete")).resolves.toBeUndefined()
    expect(showWarning).not.toHaveBeenCalled()
  })

  test("early check blocks agent calls", async () => {
    await expect(runAsAgent("mcp", () => assertWriteNotBlocked(denied, "delete"))).rejects.toThrow()
  })
})

describe("early check in block mode", () => {
  test("throws without dialog", async () => {
    setPolicy({ enabled: true, rules: sandboxRules })
    await expect(
      assertWriteNotBlocked(target({ name: "ZX", packageName: "ZPROD" }), "delete")
    ).rejects.toThrow(WritePolicyError)
    expect(showWarning).not.toHaveBeenCalled()
  })
})

describe("target resolution", () => {
  const objectPath = vi.fn()
  beforeEach(() => {
    setPolicy({ enabled: true })
    mockGetRoot.mockReturnValue({ service: { objectPath } })
  })

  test("packageFromPath returns the immediate package", () => {
    const steps = [step("DEVC/K", "ZMAIN"), step("DEVC/K", "ZSUB"), step("CLAS/OC", "ZCL_X")]
    expect(packageFromPath(steps, "ZCL_X")).toBe("ZSUB")
    expect(packageFromPath([step("DEVC/K", "ZMAIN"), step("DEVC/K", "ZSUB")], "ZSUB")).toBe("ZMAIN")
    expect(packageFromPath([], "ZCL_X")).toBeUndefined()
  })

  test("includes resolve to their main object", async () => {
    objectPath.mockResolvedValue([step("DEVC/K", "Z_AI_SANDBOX"), step("CLAS/OC", "ZCL_MAIN")])
    const main = { type: "CLAS/OC", name: "ZCL_MAIN", path: "/sap/bc/adt/oo/classes/zcl_main" }
    const include = { type: "CLAS/I", name: "ZCL_MAIN======CCIMP", path: "/inc", lockObject: main }
    ;(main as any).lockObject = main

    const result = await targetFromObject("dev100", include as any)

    expect(result).toEqual({
      connectionId: "dev100",
      name: "ZCL_MAIN",
      type: "CLAS/OC",
      packageName: "Z_AI_SANDBOX"
    })
    expect(objectPath).toHaveBeenCalledWith("/sap/bc/adt/oo/classes/zcl_main")
  })

  test("caches package lookups", async () => {
    objectPath.mockResolvedValue([step("DEVC/K", "$TMP"), step("PROG/P", "ZPROG")])
    const obj: any = { type: "PROG/P", name: "ZPROG", path: "/p" }
    obj.lockObject = obj
    await targetFromObject("dev100", obj)
    await targetFromObject("dev100", obj)
    expect(objectPath).toHaveBeenCalledTimes(1)
  })

  test("unresolvable package yields undefined", async () => {
    objectPath.mockRejectedValue(new Error("404"))
    const obj: any = { type: "PROG/P", name: "ZPROG", path: "/p" }
    obj.lockObject = obj
    expect((await targetFromObject("dev100", obj)).packageName).toBeUndefined()
  })

  test("function modules take the package of their function group", async () => {
    objectPath.mockResolvedValue([step("DEVC/K", "ZPROD"), step("FUGR/F", "ZFG")])
    const result = await creationTarget(
      "dev100",
      { objtype: "FUGR/FF", name: "Z_FM", parentName: "zfg" },
      "$TMP"
    )
    expect(result.packageName).toBe("ZPROD")
    expect(objectPath).toHaveBeenCalledWith("/sap/bc/adt/fugr/f/zfg")
  })

  test("regular objects use the requested package", async () => {
    const result = await creationTarget("dev100", { objtype: "CLAS/OC", name: "ZCL_X" }, "$TMP")
    expect(result).toEqual({
      connectionId: "dev100",
      name: "ZCL_X",
      type: "CLAS/OC",
      packageName: "$TMP"
    })
    expect(objectPath).not.toHaveBeenCalled()
  })

  test("does not contact SAP while the policy is disabled", async () => {
    setPolicy({ enabled: false })
    const findByAdtUri = vi.fn()
    mockGetRoot.mockReturnValue({ service: { objectPath }, findByAdtUri })
    const obj: any = { type: "PROG/P", name: "ZPROG", path: "/p" }
    obj.lockObject = obj

    expect(await targetFromObject("dev100", obj)).toEqual({
      connectionId: "dev100",
      name: "ZPROG",
      type: "PROG/P",
      packageName: undefined
    })
    expect(await targetFromAdtObject("dev100", "PROG/P", "ZPROG", "/p")).toEqual({
      connectionId: "dev100",
      name: "ZPROG",
      type: "PROG/P"
    })
    await creationTarget("dev100", { objtype: "FUGR/FF", name: "Z_FM", parentName: "ZFG" }, "$TMP")

    expect(mockGetRoot).not.toHaveBeenCalled()
    expect(objectPath).not.toHaveBeenCalled()
    expect(findByAdtUri).not.toHaveBeenCalled()
  })

  test("opens a closed connection, so package rules of a denylist still block", async () => {
    setPolicy({ enabled: true, mode: "denylist", rules: [{ packages: ["ZPROD"] }] })
    objectPath.mockResolvedValue([step("DEVC/K", "ZPROD"), step("PROG/P", "ZPROG")])

    await expect(
      assertTextElementsAllowed(await textElementsTarget("dev100", "ZPROG"))
    ).rejects.toThrow(WritePolicyError)
    expect(getOrCreateRoot).toHaveBeenCalledWith("dev100")
  })

  describe("assertSaveNotBlocked", () => {
    const uri = { authority: "dev100", path: "/zprog" } as any
    const getNodeAsync = vi.fn()
    beforeEach(() => {
      const object: any = { type: "PROG/P", name: "ZPROG", path: "/p" }
      object.lockObject = object
      getNodeAsync.mockResolvedValue({ object })
      mockGetRoot.mockReturnValue({ service: { objectPath }, getNodeAsync })
      objectPath.mockResolvedValue([step("DEVC/K", "ZPROD"), step("PROG/P", "ZPROG")])
    })

    test("refuses a file whose object may not be written", async () => {
      setPolicy({ enabled: true, rules: [{ packages: ["$TMP"] }] })
      await expect(assertSaveNotBlocked(uri)).rejects.toThrow(/"write".*PROG\/P ZPROG.*ZPROD/)
    })

    test("accepts an allowed file", async () => {
      setPolicy({ enabled: true, rules: [{ packages: ["ZPROD"] }] })
      await expect(assertSaveNotBlocked(uri)).resolves.toBeUndefined()
    })

    test("leaves files that are no ABAP source to the file system provider", async () => {
      setPolicy({ enabled: true, rules: [] })
      getNodeAsync.mockResolvedValue(undefined)
      await expect(assertSaveNotBlocked(uri)).resolves.toBeUndefined()
    })

    test("does not contact SAP while the policy is disabled", async () => {
      setPolicy({ enabled: false })
      await assertSaveNotBlocked(uri)
      expect(mockGetRoot).not.toHaveBeenCalled()
    })
  })

  describe("targetFromAdtObject", () => {
    const findByAdtUri = vi.fn()
    beforeEach(() => {
      setPolicy({ enabled: true })
      mockGetRoot.mockReturnValue({ service: { objectPath }, findByAdtUri })
      objectPath.mockResolvedValue([step("DEVC/K", "ZPKG"), step("CLAS/OC", "ZCL_MAIN")])
    })

    test("resolves includes found in the filesystem to their main object", async () => {
      const main: any = { type: "CLAS/OC", name: "ZCL_MAIN", path: "/classes/zcl_main" }
      main.lockObject = main
      const include = {
        type: "CLAS/I",
        name: "ZCL_MAIN======CCIMP",
        path: "/inc",
        lockObject: main
      }
      findByAdtUri.mockResolvedValue({ file: { object: include } })

      const result = await targetFromAdtObject("dev100", "CLAS/I", "ZCL_MAIN======CCIMP", "/inc")

      expect(result).toEqual({
        connectionId: "dev100",
        name: "ZCL_MAIN",
        type: "CLAS/OC",
        packageName: "ZPKG"
      })
      expect(objectPath).toHaveBeenCalledWith("/classes/zcl_main")
    })

    test("falls back to the ADT URI when the object is not in the filesystem", async () => {
      findByAdtUri.mockResolvedValue(undefined)
      const result = await targetFromAdtObject("dev100", "CLAS/OC", "ZCL_MAIN", "/adt/zcl_main")
      expect(result).toEqual({
        connectionId: "dev100",
        name: "ZCL_MAIN",
        type: "CLAS/OC",
        packageName: "ZPKG"
      })
      expect(objectPath).toHaveBeenCalledWith("/adt/zcl_main")
    })

    test("falls back to the ADT URI when the filesystem lookup fails", async () => {
      findByAdtUri.mockRejectedValue(new Error("not connected"))
      const result = await targetFromAdtObject("dev100", "CLAS/OC", "ZCL_MAIN", "/adt/zcl_main")
      expect(result.packageName).toBe("ZPKG")
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("not connected"))
    })
  })

  describe("textElementsTarget", () => {
    beforeEach(() => {
      setPolicy({ enabled: true })
      objectPath.mockResolvedValue([step("DEVC/K", "ZPKG"), step("PROG/P", "ZPROG")])
    })

    test.each([
      ["zprog", undefined, "PROG/P", "ZPROG", "/sap/bc/adt/prog/p/zprog"],
      ["ZPROG.prog.abap", undefined, "PROG/P", "ZPROG", "/sap/bc/adt/prog/p/zprog"],
      ["zcl_x", "CLASS", "CLAS/OC", "ZCL_X", "/sap/bc/adt/clas/oc/zcl_x"],
      ["zfg", "FUNCTION_GROUP", "FUGR/F", "ZFG", "/sap/bc/adt/fugr/f/zfg"],
      ["z_fm.func.abap", undefined, "PROG/P", "Z_FM", "/sap/bc/adt/prog/p/z_fm"]
    ])("%s (%s) -> %s %s", async (objectName, objectType, type, name, uri) => {
      const result = await textElementsTarget("dev100", objectName, objectType)
      expect(result).toEqual({ connectionId: "dev100", name, type, packageName: "ZPKG" })
      expect(objectPath).toHaveBeenCalledWith(uri)
    })
  })

  test("packageTarget describes the package itself", () => {
    expect(packageTarget("dev100", "Z_AI_SANDBOX")).toEqual({
      connectionId: "dev100",
      name: "Z_AI_SANDBOX",
      type: "DEVC/K",
      packageName: "Z_AI_SANDBOX"
    })
  })
})
