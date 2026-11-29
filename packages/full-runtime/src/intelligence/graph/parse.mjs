import ts from "typescript";
const JS=/\.(?:[cm]?[jt]s|jsx|tsx)$/i,KT=/\.kts?$/i;
export function supportedLanguage(path){return JS.test(path)?"js-ts":KT.test(path)?"kotlin-lexical":null;}
const MAX_SYMBOLS=256,MAX_IMPORTS=128;
function sourcePos(file,node){const p=file.getLineAndCharacterOfPosition(node.getStart(file));return {offset:node.getStart(file),line:p.line+1,column:p.character+1};}
function parseTs(path,text){
  const file=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true);
  const symbols=[],imports=[],limitations=["Syntax declarations and relative file imports only; no type checking, alias/path mapping, overload resolution or reference analysis."];
  let truncated=false;
  const add=(target,value,max)=>{if(target.length<max)target.push(value);else truncated=true;};
  function declaration(node,scope){
    let kind=null;
    if(ts.isFunctionDeclaration(node))kind="function";
    else if(ts.isClassDeclaration(node))kind="class";
    else if(ts.isInterfaceDeclaration(node))kind="interface";
    else if(ts.isTypeAliasDeclaration(node))kind="type";
    else if(ts.isEnumDeclaration(node))kind="enum";
    else if(ts.isVariableDeclaration(node))kind="variable";
    else if(ts.isMethodDeclaration(node)||ts.isMethodSignature(node))kind="method";
    else if(ts.isPropertyDeclaration(node)||ts.isPropertySignature(node))kind="property";
    else if(ts.isModuleDeclaration(node))kind="namespace";
    else if(ts.isParameter(node))kind="parameter";
    const name=node.name;
    if(kind&&name&&(ts.isIdentifier(name)||ts.isStringLiteral(name)||ts.isNumericLiteral(name))&&name.text.length<=256){
      add(symbols,{name:name.text,kind,scope,...sourcePos(file,name),end:name.getEnd(),confidence:"syntax"},MAX_SYMBOLS);
      if(["function","class","method","interface","namespace"].includes(kind))scope=[...scope,name.text.slice(0,128)+"@"+node.getStart(file)];
    }else if(ts.isFunctionLike(node)||ts.isBlock(node))scope=[...scope,"scope@"+node.getStart(file)];
    return scope.slice(-16);
  }
  function visit(node,scope){
    const next=declaration(node,scope);
    if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)){
      if(node.moduleSpecifier&&ts.isStringLiteral(node.moduleSpecifier))add(imports,{specifier:node.moduleSpecifier.text.length<=1024?node.moduleSpecifier.text:null,kind:ts.isImportDeclaration(node)?"import":"re-export",...sourcePos(file,node.moduleSpecifier),confidence:"syntax"},MAX_IMPORTS);
    }else if(ts.isImportEqualsDeclaration(node)&&ts.isExternalModuleReference(node.moduleReference)&&node.moduleReference.expression&&ts.isStringLiteral(node.moduleReference.expression)){
      const spec=node.moduleReference.expression;add(imports,{specifier:spec.text.length<=1024?spec.text:null,kind:"import-equals",...sourcePos(file,spec),confidence:"syntax"},MAX_IMPORTS);
    }else if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||(ts.isIdentifier(node.expression)&&node.expression.text==="require"))){
      const argument=node.arguments[0];add(imports,{specifier:argument&&ts.isStringLiteral(argument)&&argument.text.length<=1024?argument.text:null,kind:"dynamic",...sourcePos(file,node),confidence:"unresolved"},MAX_IMPORTS);
    }
    ts.forEachChild(node,child=>visit(child,next));
  }
  visit(file,[]);
  if(file.parseDiagnostics?.length)limitations.push("Syntax diagnostics present; recovered AST may omit or misidentify declarations.");
  return {language:"js-ts",symbols,imports,limitations,truncated,partial:truncated||Boolean(file.parseDiagnostics?.length)};
}
// Kotlin is deliberately lexical, not AST/semantic. Mask comments and string
// contents while preserving offsets; only anchored candidate declarations/imports.
function maskKotlin(text){
  let result="",i=0,block=0,mode=null;
  while(i<text.length){
    const c=text[i],next=text.slice(i,i+2),triple=text.slice(i,i+3);
    const put=n=>{for(let j=0;j<n;j++)result+=text[i+j]==="\n"?"\n":" ";i+=n;};
    if(block){if(next==="/*"){block++;put(2);}else if(next==="*/"){block--;put(2);}else put(1);continue;}
    if(mode==="line"){if(c==="\n"){result+=c;i++;mode=null;}else put(1);continue;}
    if(mode==="triple"){if(triple==='"""'){put(3);mode=null;}else put(1);continue;}
    if(mode){if(c==="\\"&&i+1<text.length)put(2);else if(c===mode){put(1);mode=null;}else put(1);continue;}
    if(next==="//"){mode="line";put(2);}
    else if(next==="/*"){block=1;put(2);}
    else if(triple==='"""'){mode="triple";put(3);}
    else if(c==='"'||c==="'"){mode=c;put(1);}
    else{result+=c;i++;}
  }
  return result;
}
function parseKotlin(path,text){
  const masked=maskKotlin(text),symbols=[],imports=[];
  let offset=0,line=0,truncated=false,pkg="",depth=0;
  const add=(target,value,max)=>{if(target.length<max)target.push(value);else truncated=true;};
  for(const row of masked.split("\n")){
    line++;
    const packageMatch=row.match(/^\s*package\s+([\w.]+)/);if(packageMatch)pkg=packageMatch[1].slice(0,512);
    const imp=row.match(/^\s*import\s+([\w.]+\*?)(?:\s+as\s+\w+)?/);
    if(imp){const start=row.indexOf(imp[1]);add(imports,{specifier:imp[1].length<=1024?imp[1]:null,kind:"kotlin-import",line,column:start+1,offset:offset+start,confidence:"lexical"},MAX_IMPORTS);}
    const dec=row.match(/^\s*(?:(?:public|private|protected|internal|open|abstract|override|suspend|inline|data|sealed|enum|annotation|companion|actual|expect|lateinit|const|tailrec|operator|infix|external)\s+)*(class|interface|object|fun|val|var|typealias)\s+([A-Za-z_]\w*)/);
    if(dec&&dec[2].length<=256){const start=dec[0].lastIndexOf(dec[2]);add(symbols,{name:dec[2],kind:dec[1],scope:depth===0?[pkg]:[pkg,"lexical-depth:"+depth],qualified:depth===0&&pkg?pkg+"."+dec[2]:null,line,column:start+1,offset:offset+start,end:offset+start+dec[2].length,confidence:"lexical"},MAX_SYMBOLS);}
    for(const c of row){if(c==="{")depth++;else if(c==="}")depth=Math.max(0,depth-1);}
    offset+=row.length+1;
  }
  return {language:"kotlin-lexical",symbols,imports,limitations:["Lexical candidates only; Kotlin multiline syntax, extensions, generics, backticks, DI, generated sources and semantic resolution are not supported."],truncated,partial:true};
}
export function parseFile(file){
  const language=supportedLanguage(file.path);
  return language==="js-ts"?parseTs(file.path,file.text):language==="kotlin-lexical"?parseKotlin(file.path,file.text):{language:"unsupported",symbols:[],imports:[],limitations:["Unsupported language; use lexical file index."],partial:true,truncated:false};
}
