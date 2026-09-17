function detectJavaVersion(version, software) {
  let javaVer = "8";
  if (parseInt(version.split(".")[0]) >= 2 && !version.startsWith("1.")) javaVer = "25";
  else if (parseInt(version.split(".")[1]) >= 20) javaVer = "21";
  else if (version.includes("1.19")) javaVer = "21";
  else if (version.includes("1.18")) javaVer = "17";
  else if (version.includes("1.17")) javaVer = "17";
  if (software === "velocity") javaVer = "17";
  if (software === "snapshot") javaVer = "25";
  return javaVer;
}

module.exports = { detectJavaVersion };
