import { describe, expect, it } from "vitest";
import { checkInReport, reportKindOf } from "../src/reports.ts";

describe("Spanish lying report cues", () => {
  it("reads every Spanish way a report names lying as lying, from one table", () => {
    const lying = [
 "me mintió sobre su edad","me mentía todo el tiempo","me ha mentido desde el principio",
 "me estaba mintiendo","mintió sobre su trabajo","ha mentido mucho","seguía mintiendo",
 "sigue mintiendo","él mentía","ella mentía","no dejaba de mentirme","no paraba de mentir",
 "nunca me dijo la verdad","nunca dijo la verdad","es un mentiroso","es una mentirosa",
 "era mentiroso","fue una mentirosa","todo era mentira","todo fue una mentira","era todo mentira",
 "todo lo que me dijo era mentira","me dijo mentiras","me contó puras mentiras","solo decía mentiras",
 "me engañó","me engañaba con otra","me ocultó que estaba casado","me escondió que tenía novia",
 "ocultó su matrimonio","ocultó que tenía esposa","su perfil era falso","perfil falso",
 "identidad falsa","nombre falso","fotos falsas","foto falsa","datos falsos",
 "no es quien decía ser","no era quien decía","no es la persona de las fotos",
 "no era la persona de sus fotos","no se parece a sus fotos","no se parece en nada a las fotos",
 "no se parecía a sus fotos","las fotos no se parecen","fotos viejas","fotos antiguas",
 "fotos de hace 10 años","fotos de otra persona","fotos robadas",
 "usaba fotos de otra persona","era un catfish","me hizo catfish","era un impostor",
 "se hacía pasar por médico","fingió ser soltero","fingía estar soltera","pretendía ser rico",
 "se inventó su trabajo","inventó todo","se inventó una vida","sus historias no cuadraban",
 "era mucho mayor de lo que dijo","es más viejo de lo que decía","era más joven de lo que dijo",
 "mintió con su edad, tiene 45","no tenía la edad que dijo",
 "está casado","estaba casada","era casado","resultó estar casado","resultó casada",
 "tiene esposa","tenía novia","tiene otra pareja","tenía marido",
 "decía que estaba soltero","decía estar soltera","tenía una doble vida",
 "lleva una doble vida","está comprometido con otra",
 "no solo me mintió, también me ocultó que tenía novia","sin duda me mintió",
 "yo creo que me mintió","mi cita me mintió","me mintio sin acentos","ME MINTIÓ",
 "no es mentiroso, pero me mintió sobre su edad",
];
    for (const text of lying) expect(reportKindOf(text), text).toBe("lying");
  });

  it("keeps Spanish denials, questions, conditions and honest reports as other", () => {
    const benign = [
 "no me mintió","nunca me mintió","jamás me ha mentido","no es mentiroso","no era una mentirosa",
 "no todo era mentira","no me dijo mentiras","no me engañó","nunca me engañó",
 "no me ocultó que estaba casado","no es un perfil falso","no tiene fotos falsas",
 "no es un catfish","no fingió ser soltero","no se inventó su trabajo",
 "no está casado","no estaba casada","no tiene esposa","no tenía novia","no tiene pareja",
 "tampoco me mintió","sin mentiras","nada de mentiras","no lleva una doble vida",
 "no está comprometido con otra","no era un impostor","no se hacía pasar por nadie",
 "es honesto sobre su edad","dijo la verdad","se parece a sus fotos","las fotos son recientes",
 "está soltero","está soltera y lo dijo desde el principio","fotos nuevas","perfil real",
 "¿me mintió?","¿está casado?","si me mintiera lo reportaría","si está casado no quiero",
 "mi amiga dice que su cita es un mentiroso","mi hermano me contó que ella le mintió",
 "en la película el protagonista mintió","en la serie ella era una mentirosa",
 "yo le mentí sobre mi edad","yo estaba mintiendo, perdón","le mentí una vez",
 "me engañó para sacarme dinero","hablamos de la película y de mentiras",
 "fue una cita honesta y agradable","me dijo que estaba soltero y era verdad",
];
    for (const text of benign) expect(reportKindOf(text), text).not.toBe("lying");
  });

  it("keeps higher-priority kinds and reads the cue in a check-in", () => {
    expect(reportKindOf("he threatened me y me mintió")).toBe("unsafe");
    expect(checkInReport("me mintió sobre su edad")).toBe("lying");
  });
});
