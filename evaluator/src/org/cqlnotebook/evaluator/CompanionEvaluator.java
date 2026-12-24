// NDJSON companion evaluator; see evaluator/PROTOCOL.md
package org.cqlnotebook.evaluator;

import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.context.FhirVersionEnum;
import ca.uhn.fhir.repository.IRepository;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintStream;
import java.io.PrintWriter;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;
import kotlin.Pair;
import kotlinx.io.Source;
import org.cqframework.cql.cql2elm.CqlCompilerException;
import org.cqframework.cql.cql2elm.CqlTranslator;
import org.cqframework.cql.cql2elm.DefaultModelInfoProvider;
import org.cqframework.cql.cql2elm.LibraryManager;
import org.cqframework.cql.cql2elm.LibrarySourceProvider;
import org.cqframework.cql.cql2elm.ModelManager;
import org.cqframework.cql.cql2elm.model.CompiledLibrary;
import org.cqframework.fhir.npm.LibraryLoader;
import org.cqframework.fhir.npm.NpmLibrarySourceProvider;
import org.cqframework.fhir.npm.NpmModelInfoProvider;
import org.cqframework.fhir.npm.NpmProcessor;
import org.cqframework.fhir.utilities.IGContext;
import org.hl7.cql.model.NamespaceInfo;
import org.hl7.cql.model.NamespaceManager;
import org.hl7.elm.r1.ExpressionDef;
import org.hl7.elm.r1.FunctionDef;
import org.hl7.elm.r1.Library;
import org.hl7.elm.r1.VersionedIdentifier;
import org.opencds.cqf.cql.engine.execution.Cache;
import org.opencds.cqf.cql.engine.execution.CqlEngine;
import org.opencds.cqf.cql.engine.execution.Environment;
import org.opencds.cqf.cql.engine.execution.EvaluationParams;
import org.opencds.cqf.cql.engine.execution.EvaluationResult;
import org.opencds.cqf.cql.engine.execution.EvaluationResults;
import org.opencds.cqf.cql.engine.execution.ExpressionResult;
import org.opencds.cqf.cql.engine.runtime.Value;
import org.opencds.cqf.cql.ls.core.utility.Converters;
import org.opencds.cqf.cql.ls.server.repository.ig.standard.IgStandardRepository;
import org.opencds.cqf.fhir.cql.Engines;
import org.opencds.cqf.fhir.cql.EvaluationSettings;
import org.opencds.cqf.fhir.cql.engine.retrieve.RetrieveSettings;
import org.opencds.cqf.fhir.utility.repository.ProxyRepository;

public final class CompanionEvaluator {
  private static final Pattern BARE_DATE = Pattern.compile("@(\\d{4}-\\d{2}-\\d{2})(?!T)");

  private final ObjectMapper mapper;
  private final Map<String, Session> sessions = new ConcurrentHashMap<>();

  public CompanionEvaluator() {
    mapper = new ObjectMapper();
    mapper.configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);
  }

  public static void main(String[] args) throws Exception {
    PrintStream jsonOut =
        new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);
    System.setOut(
        new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8));
    new CompanionEvaluator().run(System.in, jsonOut);
  }

  private void run(InputStream stdin, PrintStream jsonOut) throws Exception {
    BufferedReader in =
        new BufferedReader(new InputStreamReader(stdin, StandardCharsets.UTF_8));
    PrintWriter out =
        new PrintWriter(new OutputStreamWriter(jsonOut, StandardCharsets.UTF_8), false);
    String line;
    while ((line = in.readLine()) != null) {
      if (line.isBlank()) {
        continue;
      }
      ObjectNode response;
      try {
        response = handleLine(line);
      } catch (Exception e) {
        String id = "";
        try {
          JsonNode node = mapper.readTree(line);
          if (node.hasNonNull("id")) {
            id = node.get("id").asText();
          }
        } catch (Exception ignored) {
          // keep empty id
        }
        response = error(id, messageOf(e));
      }
      out.println(mapper.writeValueAsString(response));
      out.flush();
    }
  }

  private ObjectNode handleLine(String line) throws Exception {
    JsonNode req = mapper.readTree(line);
    String id = text(req, "id");
    String op = text(req, "op");
    String sessionId = text(req, "sessionId");
    if ("close".equals(op)) {
      if (sessionId != null) {
        sessions.remove(sessionId);
      }
      ObjectNode ok = mapper.createObjectNode();
      ok.put("id", id == null ? "" : id);
      ok.put("ok", true);
      ok.putArray("logs");
      return ok;
    }
    if (!"evaluate".equals(op)) {
      ObjectNode unknown = error(id, "unknown op");
      unknown.put("ok", false);
      return unknown;
    }
    return evaluate(req);
  }

  private ObjectNode evaluate(JsonNode req) throws Exception {
    long totalStart = System.nanoTime();
    String id = text(req, "id");
    String sessionId = text(req, "sessionId");
    if (sessionId == null || sessionId.isEmpty()) {
      return error(id, "sessionId is required");
    }
    String libraryDir = text(req, "libraryDir");
    String libraryName = text(req, "libraryName");
    String libraryVersion = text(req, "libraryVersion");
    String fhirVersion = text(req, "fhirVersion");
    String igRoot = emptyToNull(text(req, "igRoot"));
    String modelUri = emptyToNull(text(req, "modelUri"));
    String terminologyDir = emptyToNull(text(req, "terminologyDir"));
    List<String> includePaths = stringList(req.get("includePaths"));
    boolean reset = req.path("reset").asBoolean(false);
    boolean clearCache = req.has("clearCache") && req.get("clearCache").asBoolean(false);
    List<String> requested = stringList(req.get("expressions"));
    List<String> invalidate = stringList(req.get("invalidate"));

    long sessionStart = System.nanoTime();
    Session session = sessions.get(sessionId);
    if (session == null
        || reset
        || !Objects.equals(session.fhirVersion, fhirVersion)
        || !Objects.equals(session.libraryName, libraryName)
        || !Objects.equals(session.libraryDir, libraryDir)
        || !Objects.equals(session.libraryVersion, libraryVersion)
        || !Objects.equals(session.igRoot, igRoot)
        || !Objects.equals(session.modelUri, modelUri)
        || !Objects.equals(session.terminologyDir, terminologyDir)
        || !Objects.equals(session.includePaths, includePaths)) {
      try {
        session =
            createSession(
                libraryDir,
                libraryName,
                libraryVersion,
                fhirVersion,
                igRoot,
                modelUri,
                terminologyDir,
                includePaths);
      } catch (IllegalArgumentException e) {
        return error(id, messageOf(e));
      }
      sessions.put(sessionId, session);
    }
    long sessionNanos = System.nanoTime() - sessionStart;

    if (libraryName == null || libraryName.isEmpty()) {
      return error(id, "libraryName is required");
    }
    if (libraryDir == null || libraryDir.isEmpty()) {
      return error(id, "libraryDir is required");
    }

    long hashStart = System.nanoTime();
    File cqlFile = resolveCqlFile(libraryDir, libraryName, libraryVersion);
    if (cqlFile == null || !cqlFile.isFile()) {
      return error(id, "CQL file not found for " + libraryName);
    }
    byte[] bytes = Files.readAllBytes(cqlFile.toPath());
    String hash = sha256(bytes);
    VersionedIdentifier libraryId = libraryId(libraryName, libraryVersion);
    if (!Objects.equals(hash, session.sourceHash)) {
      removeCompiled(session.libraryManager, libraryId);
      session.sourceHash = hash;
    }
    long hashNanos = System.nanoTime() - hashStart;

    long compileStart = System.nanoTime();
    List<CqlCompilerException> compileErrors = new ArrayList<>();
    CompiledLibrary compiled = session.libraryManager.resolveLibrary(libraryId, compileErrors);
    long compileNanos = System.nanoTime() - compileStart;
    if (CqlCompilerException.hasErrors(compileErrors)) {
      return error(id, compileErrors.get(0).getMessage());
    }

    long evictStart = System.nanoTime();
    Set<String> functionNames = functionNames(compiled);
    Cache cache = session.engine.getCache();
    if (clearCache && !reset) {
      cache.getExpressions().clear();
      cache.getFunctionResults().clear();
    } else {
      evictExpressions(cache, libraryId, invalidate);
      if (reset || containsAny(functionNames, invalidate)) {
        cache.getFunctionResults().clear();
      }
    }
    long evictNanos = System.nanoTime() - evictStart;

    List<String> names = requested;
    if (names.isEmpty()) {
      names = expressionNames(compiled);
    }

    Set<String> cachedAfterInvalidate = new LinkedHashSet<>();
    Map<String, ExpressionResult> cachedExprs = expressionsFor(cache, libraryId);
    if (cachedExprs != null) {
      cachedAfterInvalidate.addAll(cachedExprs.keySet());
    }
    Set<String> cachedBefore = new LinkedHashSet<>();
    for (String name : names) {
      if (cache.isExpressionCached(libraryId, name)) {
        cachedBefore.add(name);
      }
    }

    EvaluationParams.LibraryParams.Builder libBuilder =
        new EvaluationParams.LibraryParams.Builder();
    libBuilder.expressions(names);
    EvaluationParams.Builder paramsBuilder = new EvaluationParams.Builder();
    paramsBuilder.library(libraryId, libBuilder.build());

    JsonNode contextNode = req.get("context");
    if (contextNode != null && contextNode.isObject()) {
      String contextName = text(contextNode, "contextName");
      String contextValue = text(contextNode, "contextValue");
      if (contextName != null && contextValue != null) {
        paramsBuilder.setContextParameter(new Pair<>(contextName, contextValue));
      }
    }

    long paramsStart = System.nanoTime();
    Map<String, Value> paramValues;
    try {
      paramValues = parseParameterValues(req.get("parameters"));
    } catch (Exception e) {
      return error(id, messageOf(e));
    }
    if (paramValues != null && !paramValues.isEmpty()) {
      paramsBuilder.setParameters(paramValues);
    }
    long paramsNanos = System.nanoTime() - paramsStart;

    long evalStart = System.nanoTime();
    EvaluationResult evalResult = null;
    if (!names.isEmpty()) {
      EvaluationResults results = session.engine.evaluate(paramsBuilder.build());
      if (results.hasExceptions()) {
        RuntimeException ex = results.getExceptionFor(libraryId);
        if (ex == null && !results.getExceptions().isEmpty()) {
          ex = results.getExceptions().values().iterator().next();
        }
        return error(id, ex != null ? messageOf(ex) : "evaluation failed");
      }
      evalResult = results.getResultFor(libraryId);
      if (evalResult == null) {
        evalResult = results.getOnlyResultOrThrow();
      }
    }
    long evalNanos = System.nanoTime() - evalStart;

    List<String> evaluated = new ArrayList<>();
    List<String> reused = new ArrayList<>();
    Set<String> requestedSet = new LinkedHashSet<>(names);
    for (String name : names) {
      if (cachedBefore.contains(name)) {
        reused.add(name);
      } else {
        evaluated.add(name);
      }
    }
    for (String name : cachedAfterInvalidate) {
      if (!requestedSet.contains(name) && !reused.contains(name)) {
        reused.add(name);
      }
    }

    ObjectNode resp = mapper.createObjectNode();
    resp.put("id", id == null ? "" : id);
    resp.put("ok", true);
    resp.put("libraryName", libraryName);
    ArrayNode exprArr = resp.putArray("expressions");
    for (String name : names) {
      ObjectNode item = exprArr.addObject();
      item.put("name", name);
      Object value = null;
      if (evalResult != null) {
        ExpressionResult er = evalResult.get(name);
        if (er != null) {
          value = er.getValue();
        }
      }
      item.put("value", String.valueOf(value));
      item.put("cached", cachedBefore.contains(name));
    }
    ArrayNode evaluatedArr = resp.putArray("evaluated");
    for (String name : evaluated) {
      evaluatedArr.add(name);
    }
    ArrayNode reusedArr = resp.putArray("reused");
    for (String name : reused) {
      reusedArr.add(name);
    }
    resp.putArray("logs");
    long totalNanos = System.nanoTime() - totalStart;
    ObjectNode timings = mapper.createObjectNode();
    timings.put("session", nanosToMs(sessionNanos));
    timings.put("hash", nanosToMs(hashNanos));
    timings.put("compile", nanosToMs(compileNanos));
    timings.put("evict", nanosToMs(evictNanos));
    timings.put("params", nanosToMs(paramsNanos));
    timings.put("evaluate", nanosToMs(evalNanos));
    timings.put("total", nanosToMs(totalNanos));
    resp.set("timingsMs", timings);
    return resp;
  }

  private static double nanosToMs(long nanos) {
    return Math.round((nanos / 1_000_000.0) * 100.0) / 100.0;
  }

  private static Session createSession(
      String libraryDir,
      String libraryName,
      String libraryVersion,
      String fhirVersion,
      String igRoot,
      String modelUri,
      String terminologyDir,
      List<String> includePaths) {
    Session session = new Session();
    session.libraryDir = libraryDir;
    session.libraryName = libraryName;
    session.libraryVersion = libraryVersion;
    session.fhirVersion = fhirVersion;
    session.igRoot = igRoot;
    session.modelUri = modelUri;
    session.terminologyDir = terminologyDir;
    session.includePaths = new ArrayList<>(includePaths);

    IgNpmSetup igNpm = initIgNpm(igRoot);

    if (modelUri == null) {
      ModelManager mm = new ModelManager();
      LibraryManager lm = new LibraryManager(mm);
      if (libraryDir != null) {
        lm.getLibrarySourceLoader().registerProvider(new DirLibrarySourceProvider(libraryDir));
      }
      for (String includePath : includePaths) {
        lm.getLibrarySourceLoader().registerProvider(new DirLibrarySourceProvider(includePath));
      }
      registerLocalModelInfoProviders(mm, libraryDir, includePaths);
      if (igNpm != null) {
        registerNpmOnManagers(igNpm, mm, lm);
      }
      CqlEngine engine = new CqlEngine(new Environment(lm));
      engine.getCache().setExpressionCaching(true);
      session.libraryManager = lm;
      session.engine = engine;
      return session;
    }

    FhirVersionEnum versionEnum;
    try {
      String version = fhirVersion == null || fhirVersion.isEmpty() ? "R4" : fhirVersion;
      versionEnum = FhirVersionEnum.valueOf(version);
    } catch (IllegalArgumentException e) {
      throw new IllegalArgumentException("invalid fhirVersion: " + fhirVersion);
    }

    FhirContext ctx = FhirContext.forCached(versionEnum);
    IRepository data = new IgStandardRepository(ctx, uriToPath(modelUri));
    IRepository terminology =
        terminologyDir != null
            ? new IgStandardRepository(ctx, Paths.get(terminologyDir))
            : data;
    IRepository repo = new ProxyRepository(data, data, terminology);
    EvaluationSettings settings = EvaluationSettings.getDefault();
    settings
        .getRetrieveSettings()
        .setSearchParameterMode(RetrieveSettings.SEARCH_FILTER_MODE.FILTER_IN_MEMORY)
        .setTerminologyParameterMode(RetrieveSettings.TERMINOLOGY_FILTER_MODE.FILTER_IN_MEMORY);
    if (libraryDir != null) {
      settings.getLibrarySourceProviders().add(new DirLibrarySourceProvider(libraryDir));
    }
    for (String includePath : includePaths) {
      settings.getLibrarySourceProviders().add(new DirLibrarySourceProvider(includePath));
    }
    if (igNpm != null && igNpm.npmProcessor != null) {
      settings.setNpmProcessor(igNpm.npmProcessor);
      if (igNpm.npmProcessor.getNamespaces() != null) {
        for (NamespaceInfo ns : igNpm.npmProcessor.getNamespaces()) {
          registerSettingsNamespace(settings, ns);
        }
      }
      registerSettingsNamespace(settings, igNpm.npmProcessor.getIgNamespace());
    }
    CqlEngine engine = Engines.forRepository(repo, settings);
    engine.getCache().setExpressionCaching(true);
    session.engine = engine;
    session.libraryManager = engine.getEnvironment().getLibraryManager();
    registerLocalModelInfoProviders(
        session.libraryManager.getModelManager(), libraryDir, includePaths);
    if (igNpm != null) {
      registerNpmOnManagers(
          igNpm, session.libraryManager.getModelManager(), session.libraryManager);
    }
    return session;
  }

  private static void registerLocalModelInfoProviders(
      ModelManager modelManager, String libraryDir, List<String> includePaths) {
    if (modelManager == null) {
      return;
    }
    registerLocalModelInfoProvider(modelManager, libraryDir);
    if (includePaths != null) {
      for (String includePath : includePaths) {
        registerLocalModelInfoProvider(modelManager, includePath);
      }
    }
  }

  private static void registerLocalModelInfoProvider(ModelManager modelManager, String dir) {
    if (dir == null || dir.isBlank()) {
      return;
    }
    File folder = uriToPath(dir).toFile();
    if (!folder.isDirectory()) {
      return;
    }
    DefaultModelInfoProvider provider =
        new DefaultModelInfoProvider(new kotlinx.io.files.Path(folder));
    modelManager.getModelInfoLoader().registerModelInfoProvider(provider, true);
  }

  private static IgNpmSetup initIgNpm(String igRoot) {
    if (igRoot == null || igRoot.isBlank()) {
      return null;
    }
    try {
      Path igPath = uriToPath(igRoot);
      Path iniPath = igPath.resolve("ig.ini");
      if (!Files.isRegularFile(iniPath)) {
        return null;
      }
      IGContext igContext = new IGContext();
      igContext.initializeFromIni(iniPath.toAbsolutePath().toString());
      NpmProcessor npmProcessor = new NpmProcessor(igContext);
      return new IgNpmSetup(igContext, npmProcessor);
    } catch (Exception e) {
      throw new IllegalArgumentException(
          "Failed to initialize IG context for igRoot '" + igRoot + "': " + messageOf(e), e);
    }
  }

  private static void registerNpmOnManagers(
      IgNpmSetup igNpm, ModelManager modelManager, LibraryManager lm) {
    NpmProcessor npmProcessor = igNpm.npmProcessor;
    if (npmProcessor == null) {
      return;
    }
    try {
      if (npmProcessor.getPackageManager() != null) {
        LibraryLoader reader = new LibraryLoader(igNpm.igContext.getFhirVersion());
        modelManager
            .getModelInfoLoader()
            .registerModelInfoProvider(
                new NpmModelInfoProvider(
                    npmProcessor.getPackageManager().getNpmList(),
                    reader,
                    npmProcessor.getPackageManager()));
        lm.getLibrarySourceLoader()
            .registerProvider(
                new NpmLibrarySourceProvider(
                    npmProcessor.getPackageManager().getNpmList(),
                    reader,
                    npmProcessor.getPackageManager()));
      }
      NamespaceManager namespaceManager = lm.getNamespaceManager();
      if (npmProcessor.getNamespaces() != null) {
        for (NamespaceInfo ns : npmProcessor.getNamespaces()) {
          addNamespaceIfMissing(namespaceManager, ns);
        }
      }
      addNamespaceIfMissing(namespaceManager, npmProcessor.getIgNamespace());
    } catch (Exception e) {
      throw new IllegalArgumentException(
          "Failed to register IG NPM providers and namespaces: " + messageOf(e), e);
    }
  }

  private static void addNamespaceIfMissing(NamespaceManager namespaceManager, NamespaceInfo ns) {
    if (namespaceManager == null || !isValidNamespace(ns)) {
      return;
    }
    if (namespaceManager.resolveNamespaceUri(ns.getName()) == null) {
      try {
        namespaceManager.addNamespace(ns);
      } catch (RuntimeException ignored) {
        // Ignore duplicate name or URI across transitive NPM packages (e.g. R4 + R5 core/tx).
      }
    }
  }

  private static void registerSettingsNamespace(EvaluationSettings settings, NamespaceInfo ns) {
    if (isValidNamespace(ns)
        && !settings.getRegisteredNamespaces().containsKey(ns.getName())
        && !settings.getRegisteredNamespaces().containsValue(ns.getUri())) {
      settings.addRegisteredNamespace(ns.getName(), ns.getUri());
    }
  }

  private static boolean isValidNamespace(NamespaceInfo ns) {
    return ns != null
        && ns.getName() != null
        && !ns.getName().isEmpty()
        && ns.getUri() != null
        && !ns.getUri().isEmpty();
  }

  static Map<String, Value> parseParameterValues(JsonNode parametersNode) throws Exception {
    if (parametersNode == null || parametersNode.isNull() || !parametersNode.isArray()) {
      return null;
    }
    List<String> names = new ArrayList<>();
    List<String> expressions = new ArrayList<>();
    int i = 0;
    StringBuilder source = new StringBuilder();
    source.append("library __ParamEval__\n");
    for (JsonNode param : parametersNode) {
      if (param == null || param.isNull()) {
        continue;
      }
      String name = text(param, "name");
      String type = text(param, "type");
      String value = text(param, "value");
      if (name == null || name.isEmpty()) {
        throw new IllegalArgumentException("parameter name is required");
      }
      if (value == null) {
        throw new IllegalArgumentException("parameter value is required for " + name);
      }
      names.add(name);
      String defName = "P" + i;
      expressions.add(defName);
      source
          .append("define \"")
          .append(defName)
          .append("\": ")
          .append(coerceDateLiterals(value, type))
          .append('\n');
      i++;
    }
    if (names.isEmpty()) {
      return null;
    }

    String cql = source.toString();
    ModelManager mm = new ModelManager();
    LibraryManager lm = new LibraryManager(mm);
    lm.getLibrarySourceLoader()
        .registerProvider(new StringLibrarySourceProvider("__ParamEval__", cql));
    CqlTranslator translator = CqlTranslator.fromText(cql, lm);
    if (!translator.getErrors().isEmpty()) {
      throw new IllegalArgumentException(translator.getErrors().get(0).getMessage());
    }
    CompiledLibrary translated = translator.getTranslatedLibrary();
    if (translated != null && translated.getIdentifier() != null) {
      lm.getCompiledLibraries().put(translated.getIdentifier(), translated);
    }

    CqlEngine engine = new CqlEngine(new Environment(lm));
    VersionedIdentifier paramLibId = libraryId("__ParamEval__", null);
    EvaluationParams.LibraryParams.Builder libBuilder =
        new EvaluationParams.LibraryParams.Builder();
    libBuilder.expressions(expressions);
    EvaluationParams.Builder paramsBuilder = new EvaluationParams.Builder();
    paramsBuilder.library(paramLibId, libBuilder.build());
    EvaluationResults results = engine.evaluate(paramsBuilder.build());
    if (results.hasExceptions()) {
      RuntimeException ex = results.getExceptionFor(paramLibId);
      if (ex == null && !results.getExceptions().isEmpty()) {
        ex = results.getExceptions().values().iterator().next();
      }
      throw ex != null ? ex : new IllegalArgumentException("parameter evaluation failed");
    }
    EvaluationResult evalResult = results.getResultFor(paramLibId);
    if (evalResult == null) {
      evalResult = results.getOnlyResultOrThrow();
    }
    Map<String, Value> map = new HashMap<>();
    for (int idx = 0; idx < names.size(); idx++) {
      ExpressionResult er = evalResult.get(expressions.get(idx));
      if (er == null || er.getValue() == null) {
        throw new IllegalArgumentException(
            "failed to evaluate parameter " + names.get(idx));
      }
      map.put(names.get(idx), er.getValue());
    }
    return map;
  }

  static String coerceDateLiterals(String value, String type) {
    if (value == null || type == null || !type.toLowerCase().contains("datetime")) {
      return value;
    }
    return BARE_DATE.matcher(value).replaceAll("@$1T");
  }

  static Path uriToPath(String uriOrPath) {
    if (uriOrPath == null || uriOrPath.isEmpty()) {
      throw new IllegalArgumentException("modelUri is required");
    }
    if (uriOrPath.startsWith("file:")) {
      try {
        return Paths.get(new URI(uriOrPath));
      } catch (Exception e) {
        throw new IllegalArgumentException("invalid modelUri: " + uriOrPath, e);
      }
    }
    return Paths.get(uriOrPath);
  }

  private static VersionedIdentifier libraryId(String name, String version) {
    VersionedIdentifier id = new VersionedIdentifier().withId(name);
    if (version != null && !version.isEmpty()) {
      id = id.withVersion(version);
    }
    return id;
  }

  private static void removeCompiled(LibraryManager lm, VersionedIdentifier libraryId) {
    Map<VersionedIdentifier, CompiledLibrary> compiled = lm.getCompiledLibraries();
    compiled.remove(libraryId);
    List<VersionedIdentifier> extra = new ArrayList<>();
    for (VersionedIdentifier key : compiled.keySet()) {
      if (Objects.equals(key.getId(), libraryId.getId())
          && (libraryId.getVersion() == null
              || libraryId.getVersion().isEmpty()
              || Objects.equals(key.getVersion(), libraryId.getVersion()))) {
        extra.add(key);
      }
    }
    for (VersionedIdentifier key : extra) {
      compiled.remove(key);
    }
  }

  private static void evictExpressions(
      Cache cache, VersionedIdentifier libraryId, List<String> names) {
    if (names.isEmpty()) {
      return;
    }
    for (Map.Entry<VersionedIdentifier, Map<String, ExpressionResult>> entry :
        cache.getExpressions().entrySet()) {
      VersionedIdentifier key = entry.getKey();
      if (!sameLibrary(key, libraryId)) {
        continue;
      }
      Map<String, ExpressionResult> inner = entry.getValue();
      if (inner == null) {
        continue;
      }
      for (String name : names) {
        inner.remove(name);
      }
    }
  }

  private static Map<String, ExpressionResult> expressionsFor(
      Cache cache, VersionedIdentifier libraryId) {
    Map<String, ExpressionResult> direct = cache.getExpressions().get(libraryId);
    if (direct != null) {
      return direct;
    }
    for (Map.Entry<VersionedIdentifier, Map<String, ExpressionResult>> entry :
        cache.getExpressions().entrySet()) {
      if (sameLibrary(entry.getKey(), libraryId)) {
        return entry.getValue();
      }
    }
    return null;
  }

  private static boolean sameLibrary(VersionedIdentifier a, VersionedIdentifier b) {
    if (a == null || b == null) {
      return false;
    }
    if (!Objects.equals(a.getId(), b.getId())) {
      return false;
    }
    if (a.getVersion() == null
        || a.getVersion().isEmpty()
        || b.getVersion() == null
        || b.getVersion().isEmpty()) {
      return true;
    }
    return Objects.equals(a.getVersion(), b.getVersion());
  }

  private static List<String> expressionNames(CompiledLibrary compiled) {
    List<String> names = new ArrayList<>();
    if (compiled == null || compiled.getLibrary() == null) {
      return names;
    }
    Library library = compiled.getLibrary();
    if (library.getStatements() == null || library.getStatements().getDef() == null) {
      return names;
    }
    for (ExpressionDef def : library.getStatements().getDef()) {
      if (def instanceof FunctionDef) {
        continue;
      }
      if (def.getName() != null && !def.getName().isEmpty()) {
        names.add(def.getName());
      }
    }
    return names;
  }

  private static Set<String> functionNames(CompiledLibrary compiled) {
    Set<String> names = new LinkedHashSet<>();
    if (compiled == null || compiled.getLibrary() == null) {
      return names;
    }
    Library library = compiled.getLibrary();
    if (library.getStatements() == null || library.getStatements().getDef() == null) {
      return names;
    }
    for (ExpressionDef def : library.getStatements().getDef()) {
      if (def instanceof FunctionDef && def.getName() != null) {
        names.add(def.getName());
      }
    }
    return names;
  }

  private static boolean containsAny(Set<String> haystack, List<String> needles) {
    for (String needle : needles) {
      if (haystack.contains(needle)) {
        return true;
      }
    }
    return false;
  }

  static File resolveCqlFile(String libraryDir, String libraryName, String libraryVersion) {
    File unversioned = new File(libraryDir, libraryName + ".cql");
    if (unversioned.isFile()) {
      return unversioned;
    }
    if (libraryVersion != null && !libraryVersion.isEmpty()) {
      File versioned = new File(libraryDir, libraryName + "-" + libraryVersion + ".cql");
      if (versioned.isFile()) {
        return versioned;
      }
    }
    return unversioned;
  }

  private static String sha256(byte[] bytes) throws Exception {
    byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
    return HexFormat.of().formatHex(digest);
  }

  private static String text(JsonNode node, String field) {
    JsonNode value = node.get(field);
    if (value == null || value.isNull()) {
      return null;
    }
    return value.asText();
  }

  private static String emptyToNull(String value) {
    if (value == null || value.isEmpty()) {
      return null;
    }
    return value;
  }

  private static List<String> stringList(JsonNode node) {
    List<String> out = new ArrayList<>();
    if (node == null || node.isNull() || !node.isArray()) {
      return out;
    }
    for (JsonNode item : node) {
      if (item != null && !item.isNull()) {
        out.add(item.asText());
      }
    }
    return out;
  }

  private ObjectNode error(String id, String message) {
    ObjectNode resp = mapper.createObjectNode();
    resp.put("id", id == null ? "" : id);
    resp.put("ok", false);
    resp.put("error", message == null ? "error" : message);
    resp.putArray("logs");
    return resp;
  }

  private static String messageOf(Throwable e) {
    Throwable current = e;
    while (current != null) {
      if (current.getMessage() != null && !current.getMessage().isEmpty()) {
        return current.getMessage();
      }
      current = current.getCause();
    }
    return e.getClass().getSimpleName();
  }

  private static final class IgNpmSetup {
    final IGContext igContext;
    final NpmProcessor npmProcessor;

    IgNpmSetup(IGContext igContext, NpmProcessor npmProcessor) {
      this.igContext = igContext;
      this.npmProcessor = npmProcessor;
    }
  }

  private static final class Session {
    CqlEngine engine;
    LibraryManager libraryManager;
    String libraryDir;
    String libraryName;
    String libraryVersion;
    String fhirVersion;
    String igRoot;
    String modelUri;
    String terminologyDir;
    List<String> includePaths;
    String sourceHash;
  }

  static final class DirLibrarySourceProvider implements LibrarySourceProvider {
    private final String libraryDir;

    DirLibrarySourceProvider(String libraryDir) {
      this.libraryDir = libraryDir;
    }

    @Override
    public Source getLibrarySource(VersionedIdentifier libraryIdentifier) {
      if (libraryIdentifier == null || libraryIdentifier.getId() == null) {
        return null;
      }
      File file =
          resolveCqlFile(libraryDir, libraryIdentifier.getId(), libraryIdentifier.getVersion());
      if (file == null || !file.isFile()) {
        return null;
      }
      try {
        String text = Files.readString(file.toPath(), StandardCharsets.UTF_8);
        return Converters.INSTANCE.stringToSource(text);
      } catch (Exception e) {
        System.err.println("failed to read " + file + ": " + e.getMessage());
        return null;
      }
    }
  }

  static final class StringLibrarySourceProvider implements LibrarySourceProvider {
    private final String libraryId;
    private final String source;

    StringLibrarySourceProvider(String libraryId, String source) {
      this.libraryId = libraryId;
      this.source = source;
    }

    @Override
    public Source getLibrarySource(VersionedIdentifier libraryIdentifier) {
      if (libraryIdentifier == null || !libraryId.equals(libraryIdentifier.getId())) {
        return null;
      }
      return Converters.INSTANCE.stringToSource(source);
    }
  }
}
