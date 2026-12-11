// esbuild --loader:.sql=text 把 schema.sql 内联成字符串,TS 侧需要声明该导入形态
declare module '*.sql?raw' {
  const content: string;
  export default content;
}

declare module '*.sql' {
  const content: string;
  export default content;
}